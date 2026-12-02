import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { getCandles, getKalshi, getKalshiBook, getPolyBook, getPolyMarket, getSpot, windowStart, WINDOW_MS } from './marketData'
import type { Venue } from './marketData'
import { recordContractReadings, type ContractReading } from './momentum'
import { useMarketFeed } from './useMarketFeed'
import { getFills, type Fill } from './rallyData'
import Rally from './Rally'
import TradingViewChart from './TradingViewChart'
import { usd, utc } from './format'
import './btc.css'

const venues: Venue[] = ['Kalshi', 'Polymarket']
const emptyFills: Fill[] = []

function MarketWindow({ start, now, interval, setInterval, venue, setVenue, rallyOpen, setRallyOpen, signalHistory }: {
  start: number; now: number; interval: 1 | 15; setInterval: (n: 1 | 15) => void; venue: Venue; setVenue: (v: Venue) => void
  rallyOpen: boolean; setRallyOpen: (open: boolean) => void
  signalHistory: Map<number, ContractReading>
}) {
  const spot = useMarketFeed(getSpot, 4000)
  const quarters = useMarketFeed(useCallback(async (signal: AbortSignal) => {
    const snapshot = await getCandles(start, 15, signal)
    signal.throwIfAborted()
    return { ...snapshot, readings: recordContractReadings(signalHistory, snapshot.bars, snapshot.asOf, start) }
  }, [signalHistory, start]), 20_000)
  const minutes = useMarketFeed(useCallback((signal: AbortSignal) =>
    interval === 1 ? getCandles(start, 1, signal) : Promise.resolve(null), [interval, start]), 20_000)
  const candles = interval === 1 ? minutes : quarters
  const poly = useMarketFeed(useCallback((s: AbortSignal) => venue === 'Polymarket' ? getPolyMarket(start, s) : Promise.resolve(null), [start, venue]), 12_000)
  const kalshi = useMarketFeed(useCallback((s: AbortSignal) => venue === 'Kalshi' ? getKalshi(start, s) : Promise.resolve(null), [start, venue]), 5000)
  const upToken = poly.data?.up, ticker = kalshi.data?.ticker
  const book = useMarketFeed(useCallback((signal: AbortSignal) => venue === 'Kalshi' ? getKalshiBook(ticker, signal) : getPolyBook(upToken, signal), [venue, ticker, upToken]), 5000)
  const market = venue === 'Kalshi' ? ticker : poly.data?.condition
  const tapes = useRef(new Map<string, Map<string, Fill>>())
  const tape = useMarketFeed(useCallback(async (signal: AbortSignal) => {
    if (!market) return null
    const batch = await getFills(venue, market, start, signal)
    const records = tapes.current.get(market) ?? new Map<string, Fill>()
    if (!signal.aborted) {
      batch.forEach(t => records.set(t.id, t))
      tapes.current.set(market, records)
    }
    return [...records.values()].sort((a, b) => b.time - a.time || b.value - a.value)
  }, [venue, market, start]), 6000)
  const fills = tape.data ?? emptyFills
  const line = (venue === 'Kalshi' ? kalshi : poly).data?.line ?? null
  const latest = spot.data && spot.data.time >= start && spot.data.time < start + WINDOW_MS ? spot.data : null
  const live = latest && latest.time >= now - 20_000 && latest.time <= now + 2000 ? latest : null
  const gap = live && line !== null ? live.price - line : null
  const seconds = Math.max(0, Math.ceil((start + WINDOW_MS - now) / 1000))
  const remaining = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
  return <section className="btc-page">
    <header className="btc-title"><div><h1>Bitcoin Up or Down</h1><p>15-minute market · {utc(start)}–{utc(start + WINDOW_MS)} UTC</p></div>
      <div className="btc-line-picker" role="group" aria-label="Market venue">{venues.map(v =>
        <button type="button" key={v} aria-pressed={venue === v} onClick={() => setVenue(v)}>{v}</button>)}</div></header>
    <dl className="btc-stats">
      <div><dt>Bitcoin price</dt><dd>{latest ? usd(latest.price) : '—'}</dd><small className={gap ? gap > 0 ? 'btc-rise' : 'btc-fall' : ''}>
        {gap !== null ? gap === 0 ? 'At target' : usd(Math.abs(gap)) + (gap > 0 ? ' above target' : ' below target') : live ? 'Coinbase spot' : latest ? 'Price delayed' : spot.failed ? 'Price unavailable' : 'Connecting'}</small></div>
      <div><dt>Price to beat</dt><dd>{line === null ? 'Pending' : usd(line)}</dd><small>{venue} target</small></div>
      <div><dt>Time left</dt><dd>{remaining}</dd></div>
    </dl>
    <TradingViewChart start={start} interval={interval} setInterval={setInterval} candles={candles.data ?? undefined}
      readings={quarters.data?.readings} signalFailed={quarters.failed} spot={live} line={line} venue={venue} failed={candles.failed} />
    <details className="btc-rally-fold" open={rallyOpen} onToggle={e => setRallyOpen(e.currentTarget.open)}>
      <summary><span><strong>Rally</strong><small>Large trades &amp; liquidity</small></span><ChevronDown size={18} aria-hidden="true" /></summary>
      {rallyOpen && <Rally key={venue} fills={fills} book={book.data} now={now} venue={venue} loaded={!!tape.data} failed={tape.failed} bookFailed={book.failed} />}
    </details>
  </section>
}

export default function BtcMarketPage() {
  const [now, setNow] = useState(Date.now)
  const [interval, setIntervalMinutes] = useState<1 | 15>(1)
  const [venue, setVenue] = useState<Venue>('Kalshi')
  const [rallyOpen, setRallyOpen] = useState(false)
  const [signalHistory] = useState(() => new Map<number, ContractReading>())
  useEffect(() => {
    const update = () => setNow(Date.now())
    const timer = setInterval(update, 1000)
    document.addEventListener('visibilitychange', update)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', update) }
  }, [])
  const start = windowStart(now)
  return <MarketWindow key={start} now={now} start={start} interval={interval} setInterval={setIntervalMinutes} venue={venue} setVenue={setVenue}
    rallyOpen={rallyOpen} setRallyOpen={setRallyOpen} signalHistory={signalHistory} />
}
