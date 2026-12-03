import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Clock3, Crosshair, CandlestickChart } from 'lucide-react'
import { getCandles, getKalshi, getKalshiBook, getPolyMarket, windowStart, WINDOW_MS } from './marketData'
import type { Venue, ChartInterval } from './marketData'
import { predictLive, type LivePrediction } from './livePrediction'
import { recordSignalChange, loadSignalHistory, saveSignalHistory, type SignalChange } from './signalHistory'
import { useMarketFeed } from './useMarketFeed'
import { usePolyStream } from './usePolyStream'
import { getFills, type Fill } from './rallyData'
import Rally from './Rally'
import LiveTradeFeed from './LiveTradeFeed'
import CoinList from './CoinList'
import CoinPricesProvider from './CoinPricesProvider'
import { useCoinPrice } from './coinPrices'
import { coins, type Coin, type CoinSymbol } from './coins'
import TradingViewChart from './TradingViewChart'
import { priceUsd, priceEmphasis } from './format'
import { useOrderFlow } from './useOrderFlow'
import OrderFlowPanel from './OrderFlowPanel'
import './btc.css'

const venues: Venue[] = ['Kalshi', 'Polymarket']
const emptyFills: Fill[] = []

function MarketWindow({ coin, start, now, interval, setInterval, venue, setVenue, flow, signalHistory, onSignal }: {
  coin: Coin; start: number; now: number; interval: ChartInterval; setInterval: (n: ChartInterval) => void; venue: Venue; setVenue: (v: Venue) => void
  signalHistory: SignalChange[]; onSignal: (change: SignalChange) => void
  flow: ReturnType<typeof useOrderFlow>
}) {
  const usd = (value: number) => priceUsd(value, coin.precision)
  const spot = useCoinPrice(coin.symbol)
  const quarters = useMarketFeed(useCallback((signal: AbortSignal) => getCandles(start, 15, signal, coin.symbol), [start, coin.symbol]), 20_000)
  const minutes = useMarketFeed(useCallback((signal: AbortSignal) => getCandles(start, 1, signal, coin.symbol), [start, coin.symbol]), 20_000)
  const otherCandles = useMarketFeed(useCallback((signal: AbortSignal) =>
    interval !== 15 && interval !== 1 ? getCandles(start, interval, signal, coin.symbol) : Promise.resolve(null), [interval, start, coin.symbol]), 20_000)
  const candles = interval === 15 ? quarters : interval === 1 ? minutes : otherCandles
  const poly = useMarketFeed(useCallback((s: AbortSignal) => venue === 'Polymarket' ? getPolyMarket(start, s, coin.symbol) : Promise.resolve(null), [start, venue, coin.symbol]), 12_000)
  const kalshi = useMarketFeed(useCallback((s: AbortSignal) => venue === 'Kalshi' ? getKalshi(start, s, coin.symbol) : Promise.resolve(null), [start, venue, coin.symbol]), 5000)
  const ticker = kalshi.data?.ticker
  const polystream = usePolyStream(venue === 'Polymarket' ? poly.data?.condition : undefined, poly.data?.up, poly.data?.down, start)
  const polledBook = useMarketFeed(useCallback((signal: AbortSignal) => venue === 'Kalshi' ? getKalshiBook(ticker, signal) : Promise.resolve(null), [venue, ticker]), 5000)
  const market = venue === 'Kalshi' ? ticker : poly.data?.condition
  const tapes = useRef(new Map<string, Map<string, Fill>>())
  const polledTape = useMarketFeed(useCallback(async (signal: AbortSignal) => {
    if (!market || venue !== 'Kalshi') return null
    const batch = await getFills(venue, market, start, signal)
    const records = tapes.current.get(market) ?? new Map<string, Fill>()
    if (!signal.aborted) {
      batch.forEach(t => records.set(t.id, t))
      tapes.current.set(market, records)
    }
    return [...records.values()].sort((a, b) => b.time - a.time || b.value - a.value)
  }, [venue, market, start]), 6000)
  const book = venue === 'Polymarket' ? {data:polystream.book,failed:polystream.failed} : polledBook
  const tape = venue === 'Polymarket' ? {data:polystream.loaded ? polystream.fills : undefined,failed:polystream.failed} : polledTape
  const fills = tape.data ?? emptyFills
  const line = (venue === 'Kalshi' ? kalshi : poly).data?.line ?? null
  const latest = spot.data && spot.data.time >= start && spot.data.time < start + WINDOW_MS ? spot.data : null
  const live = latest && latest.time >= now - 20_000 && latest.time <= now + 2000 ? latest : null
  const marketMissing = venue === 'Kalshi' && kalshi.data === null && !kalshi.failed
  const prediction: LivePrediction = marketMissing ? {direction:'Wait',over:null,reason:'No Kalshi market this round'} : predictLive({ now, start, spot: live, target: line, candles: minutes.data,
    failed: spot.failed || minutes.failed || (venue === 'Kalshi' ? kalshi.failed : poly.failed) })
  const direction = prediction.direction, validPrediction = prediction.over !== null
  useEffect(() => {
    if (validPrediction && live) onSignal({venue, round:start, time:now, price:live.price, direction})
  }, [validPrediction, live, onSignal, venue, start, now, direction])
  const displayPrice = latest ? priceEmphasis(latest.price, coin.precision) : null
  const gap = live && line !== null ? live.price - line : null
  const seconds = Math.max(0, Math.ceil((start + WINDOW_MS - now) / 1000))
  const remaining = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
  return <section className="btc-page">
    <header className="btc-price-header"><img className="btc-coin" src={coin.icon} alt={coin.name} width={43} height={43}/><span className="btc-price-number">{displayPrice ? <>{displayPrice.primary}<span>{displayPrice.secondary}</span></> : '—'}</span><div className="btc-header-stats"><span className={'btc-header-change '+(gap !== null && gap < 0 ? 'negative':'positive')}>{gap !== null && gap < 0 ? <ArrowDown size={17}/> : <ArrowUp size={17}/>}<b>{gap === null ? (marketMissing ? 'Unavailable' : '—') : (gap < 0 ? '−' : '+') + usd(Math.abs(gap))}</b><small>vs target</small></span><span className="btc-header-countdown"><Clock3 size={17}/><b>{remaining}</b><small>left in round</small></span></div><div className="btc-line-picker btc-venue-switch" role="group" aria-label="Market venue">{venues.map(v=><button key={v} aria-label={v} title={v} aria-pressed={venue===v} onClick={()=>setVenue(v)}><img src={v==='Kalshi'?'/icons/kalshi-k.png':'/polymarket.png'} alt="" width={22} height={22}/></button>)}</div></header>
    {marketMissing && <div className="btc-market-unavailable" role="status"><span>Kalshi has no {coin.symbol} market for this round.</span><button type="button" onClick={()=>setVenue('Polymarket')}>Check Polymarket</button></div>}
    <TradingViewChart coin={coin} start={start} interval={interval} setInterval={setInterval} candles={candles.data ?? undefined}
      tradeFeed={<LiveTradeFeed key={venue + start} fills={fills} now={now} venue={venue} failed={tape.failed}/>}
      prediction={prediction} signalHistory={signalHistory.filter(item => item.venue === venue)} spot={live} line={line} venue={venue} failed={candles.failed} sidebar={<>
      <OrderFlowPanel flow={flow} symbol={coin.symbol}/>

      <div className="btc-panel-row"><span className="btc-panel-icon"><Crosshair size={23}/></span><div><strong>Price to beat</strong><small>{venue} target</small></div><b>{line === null ? (marketMissing ? 'Unavailable' : 'Pending') : usd(line)}</b></div>
      <div className="btc-panel-row"><span className="btc-panel-icon"><CandlestickChart size={23}/></span><div><strong>This candle</strong><small>{coin.symbol} traded · Coinbase</small></div><b>{candles.data?.bars.at(-1)?.volume.toLocaleString('en-US',{maximumFractionDigits:2}) ?? '—'}</b></div>
    </>} activity={view => <Rally key={venue + view} initialView={view} fills={fills} book={book.data} now={now} venue={venue} loaded={!!tape.data} failed={tape.failed} bookFailed={book.failed} />} />
  </section>
}

function AssetIndicator({ coin, venue, setVenue }: { coin: Coin; venue: Venue; setVenue: (venue: Venue) => void }) {
  const [signalHistory, setSignalHistory] = useState<SignalChange[]>(() => {
    try { return loadSignalHistory(window.localStorage, Date.now(), coin.symbol) } catch { return [] }
  })
  useEffect(() => {
    try { saveSignalHistory(window.localStorage, signalHistory, coin.symbol) } catch { /* Browser storage disabled. */ }
  }, [signalHistory, coin.symbol])
  const onSignal = useCallback((change: SignalChange) => setSignalHistory(previous => recordSignalChange(previous, change)), [])
  const [now, setNow] = useState(Date.now)
  const [interval, setIntervalMinutes] = useState<ChartInterval>(15)
  useEffect(() => {
    const update = () => setNow(Date.now())
    const timer = setInterval(update, 1000)
    document.addEventListener('visibilitychange', update)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', update) }
  }, [])
  const flow = useOrderFlow(now, coin.symbol)
  const start = windowStart(now)
  return <MarketWindow key={start} coin={coin} now={now} start={start} interval={interval} setInterval={setIntervalMinutes} venue={venue} setVenue={setVenue}
    flow={flow} signalHistory={signalHistory} onSignal={onSignal} />
}

export default function BtcMarketPage() {
  const [selectedCoin, setSelectedCoin] = useState<CoinSymbol>('BTC')
  const [venue, setVenue] = useState<Venue>('Kalshi')
  const coin = coins.find(c => c.symbol === selectedCoin)!
  return <CoinPricesProvider><div className="btc-workspace"><CoinList selected={selectedCoin} onSelect={setSelectedCoin}/><div className="btc-workspace-main"><AssetIndicator key={coin.symbol} coin={coin} venue={venue} setVenue={setVenue}/></div></div></CoinPricesProvider>
}
