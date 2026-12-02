import { positive, read, WINDOW_MS, type Venue } from './marketData'

export type Fill = {
  id: string; time: number; action: 'Buy' | 'Sell'; outcome: 'Up' | 'Down'
  size: number; price: number; value: number; wallet: string | null
}
export const isUpFlow = (fill: Fill) => (fill.action === 'Buy') === (fill.outcome === 'Up')

export function windowFlow(fills: Fill[], start: number, minimum: number) {
  const minutes = Array.from({length: WINDOW_MS / 60_000}, () => ({ up: 0, down: 0, count: 0, qualifying: 0 }))
  const total = { up: 0, down: 0, count: 0 }
  const large = { up: 0, down: 0 }
  let biggest: Fill | undefined
  for (const f of fills) {
    const bin = minutes[Math.floor((f.time - start) / 60_000)]
    if (!bin) continue
    const side = isUpFlow(f) ? 'up' : 'down'
    total[side] += f.value
    total.count++
    bin[side] += f.value
    bin.count++
    if (f.value >= minimum) {
      bin.qualifying++
      large[side] += f.value
    }
    if (!biggest || f.value > biggest.value) biggest = f
  }
  return { minutes, large, biggest, total }
}

export type WindowFlow = ReturnType<typeof windowFlow>

interface KalshiPrint {
  ticker: string; trade_id: string; created_time: string; taker_outcome_side?: string; taker_side?: string
  count_fp: string; yes_price_dollars: string; no_price_dollars: string
}
interface PolyPrint {
  condition_id: string; token_id: string; transaction_hash: string; proxy_wallet: string
  side: string; outcome: string; timestamp: number; price: number; size: number
}

export async function getFills(venue: Venue, market: string, start: number, signal: AbortSignal): Promise<Fill[]> {
  const fills: Fill[] = []
  if (venue === 'Kalshi') {
    const query = new URLSearchParams({view:'trades',ticker:market,start:String(start/1000)})
    const { trades } = await read<{trades: KalshiPrint[]}>('/api/kalshi?' + query, signal)
    for (const t of trades) {
      const side = t.taker_outcome_side ?? t.taker_side
      if (t.ticker !== market || !t.trade_id || (side !== 'yes' && side !== 'no')) continue
      const price = positive(side === 'yes' ? t.yes_price_dollars : t.no_price_dollars), size = positive(t.count_fp)
      if (price && price < 1 && size) fills.push({ id: t.trade_id, time: Date.parse(t.created_time), action: 'Buy', outcome: side === 'yes' ? 'Up' : 'Down',
        size, price, value: size*price, wallet: null })
    }
  } else {
    const query = new URLSearchParams({condition: market, taker_only: 'true', limit: '250'})
    const { data } = await read<{data: PolyPrint[]}>('/api/btc/poly-trades?' + query, signal)
    // A transaction may have multiple fills, including identical legs.
    const occurrences = new Map<string, number>()
    for (const t of data) {
      if (t.condition_id !== market || !t.transaction_hash || !['BUY','SELL'].includes(t.side) || (t.outcome !== 'Up' && t.outcome !== 'Down')) continue
      const price = positive(t.price), size = positive(t.size)
      if (!price || price >= 1 || !size) continue
      const key = [t.transaction_hash,t.proxy_wallet,t.token_id,t.side,t.timestamp,size,price].join('/')
      const index = occurrences.get(key) ?? 0
      occurrences.set(key,index+1)
      fills.push({ id: key + '/' + index, time: t.timestamp*1000, action: t.side === 'BUY' ? 'Buy' : 'Sell',
        outcome: t.outcome, price, size, value: price*size, wallet: t.proxy_wallet })
    }
  }
  return fills.filter(t => t.time >= start && t.time < start + WINDOW_MS && t.time <= Date.now()+2000)
}
