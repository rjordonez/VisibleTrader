import type { CoinSymbol } from './coins'
// Times in this module are Unix milliseconds. Each fetch is scoped to a single
// quarter-hour so a slow venue rollover can't mix two different contracts.
export const WINDOW_MS = 15 * 60_000
export const windowStart = (now: number) => Math.floor(now / WINDOW_MS) * WINDOW_MS
export type ChartInterval = 1 | 3 | 5 | 15 | 30 | 60
export type Venue = 'Polymarket' | 'Kalshi'
export type Point = { time: number; price: number }
export type Ask = { price: number; size: number; time: number; minimum: number }
export type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number }
export type FeeSchedule = { rate: number; exponent: number }

export async function getResponse(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]),
  })
  if (!response.ok) throw new Error(`Feed unavailable (${response.status})`)
  return response
}

export function snapshotTime(response: Response) {
  const received = Date.now()
  const age = positive(response.headers.get('age')) ?? 0
  const generated = Date.parse(response.headers.get('date') ?? '')
  return Math.min(received - age * 1000, Number.isFinite(generated) ? generated : received)
}

export async function read<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await getResponse(url, signal)
  return response.json()
}

export function positive(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

export async function getSpot(signal: AbortSignal, symbol: CoinSymbol = 'BTC'): Promise<Point> {
  const data = await read<{price: string; time: string}>('/api/crypto-spot?view=ticker&symbol=' + symbol, signal)
  const price = positive(data.price)
  const time = Date.parse(data.time)
  if (!price || !Number.isFinite(time)) throw new Error('Invalid spot price')
  return { price, time }
}

export function aggregateCandles(bars: Candle[], interval: number, sourceInterval: number, asOf: number): Candle[] {
  if (interval === sourceInterval) return bars
  const step = interval * 60_000
  const groups = new Map<number, Candle[]>()
  for (const bar of bars) {
    const time = Math.floor(bar.time / step) * step
    groups.set(time, [...(groups.get(time) ?? []), bar])
  }
  return [...groups].flatMap(([time, rows]) => {
    // Never turn missing historical data into a complete candle.
    if (time + step <= asOf && rows.length !== interval / sourceInterval) return []
    return [{ time, open: rows[0].open, close: rows.at(-1)!.close,
      high: Math.max(...rows.map(b => b.high)), low: Math.min(...rows.map(b => b.low)),
      volume: rows.reduce((sum, b) => sum + b.volume, 0) }]
  })
}

export async function getCandles(start: number, interval: ChartInterval, signal: AbortSignal, symbol: CoinSymbol = 'BTC') {
  const step = interval * 60_000
  const sourceInterval = interval === 3 ? 1 : interval === 30 ? 15 : interval
  const from = Math.floor(start / step) * step - 90 * step
  // A future end on Coinbase can return cached, zero-volume placeholder bars.
  const requested = Date.now()
  const end = Math.min(start + WINDOW_MS, Math.floor(requested / 5000) * 5000)
  const query = new URLSearchParams({ start: new Date(from).toISOString(), end: new Date(end).toISOString(), granularity: String(sourceInterval * 60) })
  const response = await getResponse('/api/crypto-spot?view=candles&symbol=' + symbol + '&' + query, signal)
  const asOf = Math.min(end, snapshotTime(response))
  const rows: number[][] = await response.json()
  const now = Math.min(asOf, start + WINDOW_MS - 1)
  const bars = rows.filter(([time, low, high, open, close, volume]) => time * 1000 >= from && time * 1000 <= now
    && [low, high, open, close].every(positive) && low <= high && volume >= 0)
    .map(([time, low, high, open, close, volume]) => ({ time: time * 1000, low, high, open, close, volume }))
    .sort((a, b) => a.time - b.time)
  return { bars: aggregateCandles(bars, interval, sourceInterval, asOf), asOf }
}

type GammaEvent = {
  slug: string; eventMetadata?: { priceToBeat?: number }
  markets: { conditionId: string; closed: boolean; outcomes: string; clobTokenIds: string; feeSchedule?: FeeSchedule }[]
}

export async function getPolyMarket(start: number, signal: AbortSignal, symbol: CoinSymbol = 'BTC') {
  const slug = symbol.toLowerCase() + '-updown-15m-' + start / 1000
  const events = await read<GammaEvent[]>('/api/polymarket/events?slug=' + slug, signal)
  const event = events.find(e => e.slug === slug)
  const market = event?.markets.find(m => !m.closed)
  if (!market) throw new Error('Window pending')
  const names: string[] = JSON.parse(market.outcomes)
  const ids: string[] = JSON.parse(market.clobTokenIds)
  const fee = market.feeSchedule
  return {
    line: positive(event?.eventMetadata?.priceToBeat),
    condition: market.conditionId,
    up: ids[names.indexOf('Up')],
    down: ids[names.indexOf('Down')],
    fee: fee && Number.isFinite(fee.rate) && fee.rate >= 0 && fee.exponent === 1 ? fee : null,
  }
}

export type Book = { bids: Ask[]; asks: Ask[]; time: number }
export async function getPolyBook(token: string | undefined, signal: AbortSignal): Promise<Book | null> {
  if (!token) return null
  type Level = { price: string; size: string }
  const data = await read<{ asset_id: string; timestamp: string; min_order_size: string; asks: Level[]; bids: Level[] }>('/api/btc/book?token_id=' + encodeURIComponent(token), signal)
  if (data.asset_id !== token) throw new Error('Mismatched token')
  const time = positive(data.timestamp)
  if (!time) throw new Error('Missing book timestamp')
  const minimum = positive(data.min_order_size) ?? 0
  const levels = (rows: Level[]) => rows.flatMap(row => {
    const price = positive(row.price), size = positive(row.size)
    return price && price < 1 && size ? [{ price, size, time, minimum }] : []
  })
  return { time, asks: levels(data.asks).sort((a,b) => a.price-b.price), bids: levels(data.bids).sort((a,b) => b.price-a.price) }
}

export async function getKalshiBook(ticker: string | undefined, signal: AbortSignal) {
  if (!ticker) return null
  const response = await getResponse('/api/kalshi?view=book&ticker=' + encodeURIComponent(ticker), signal)
  const { orderbook_fp: book }: { orderbook_fp: { yes_dollars: string[][]; no_dollars: string[][] } } = await response.json()
  const time = snapshotTime(response)
  const levels = (rows: string[][], complement: boolean) => rows.flatMap(([p,s]) => {
    const bid = positive(p), size = positive(s)
    if (!bid || bid >= 1 || !size) return []
    return [{ price: complement ? Number((1-bid).toFixed(4)) : bid, size, time, minimum: 1 }]
  }).sort((a,b) => complement ? a.price-b.price : b.price-a.price)
  return { time, bids: levels(book.yes_dollars, false), asks: levels(book.no_dollars, true), downAsks: levels(book.yes_dollars,true) }
}

interface KalshiMarket {
  ticker: string; open_time: string; close_time: string; floor_strike: number; yes_sub_title?: string
  yes_bid_dollars: string; yes_ask_dollars: string; yes_bid_size_fp: string; yes_ask_size_fp: string
}

export async function getKalshi(start: number, signal: AbortSignal, symbol: CoinSymbol = 'BTC') {
  const response = await getResponse('/api/kalshi?view=markets&symbol=' + symbol + '&start=' + start / 1000, signal)
  const data: { markets: KalshiMarket[] } = await response.json()
  const market = data.markets.find(m => m.ticker.startsWith(`KX${symbol}15M-`) && Date.parse(m.open_time) === start && Date.parse(m.close_time) === start + WINDOW_MS)
  if (!market) throw new Error('Window pending')
  const time = snapshotTime(response)
  const ask = (price: number | null, size: string): Ask | null => {
    const depth = positive(size)
    return price && price < 1 && depth ? { price, size: depth, time, minimum: 1 } : null
  }
  const yesBid = positive(market.yes_bid_dollars)
  return {
    ticker: market.ticker,
    line: positive(market.floor_strike) ?? positive(market.yes_sub_title?.match(/^Target Price:\s*\$([\d,.]+)$/i)?.[1].replaceAll(',', '')),
    up: ask(positive(market.yes_ask_dollars), market.yes_ask_size_fp),
    down: ask(yesBid && 1 - yesBid, market.yes_bid_size_fp),
  }
}

export async function getKalshiAskHistory(ticker: string | undefined, start: number, signal: AbortSignal): Promise<Point[]> {
  if (!ticker) return []
  const query = new URLSearchParams({view:'candles',ticker,start:String(start/1000)})
  type QuoteBar = { end_period_ts: number; yes_ask?: { close_dollars?: string } }
  const data = await read<{ markets: { market_ticker: string; candlesticks: QuoteBar[] }[] }>('/api/kalshi?' + query, signal)
  const bars = data.markets.find(m => m.market_ticker === ticker)?.candlesticks ?? []
  return bars.flatMap(bar => {
    const price = positive(bar.yes_ask?.close_dollars)
    const time = bar.end_period_ts * 1000
    return price && price < 1 && time > start && time <= Date.now() && time <= start + WINDOW_MS ? [{ time: time - 60_000, price }] : []
  }).sort((a,b) => a.time - b.time)
}

export function purchaseCost(venue: Venue, ask: Ask | null, shares: number, fee: FeeSchedule | null) {
  if (!ask || ask.size < shares || ask.minimum > shares) return null
  const base = shares * ask.price
  const quadratic = base * (1 - ask.price)
  if (venue === 'Polymarket') return fee ? base + Math.round(fee.rate * quadratic * 1e5) / 1e5 : null
  // Kalshi direct member, one taker fill: round the fee, then the total debit.
  const rawFee = Math.ceil(.07 * quadratic * 1e6 - 1e-8) / 1e6
  return Math.ceil((base + rawFee) * 1e4 - 1e-8) / 1e4
}
