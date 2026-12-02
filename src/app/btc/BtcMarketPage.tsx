import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CandlestickChart, ChevronDown } from 'lucide-react'
import { getCandles, getKalshi, getKalshiAskHistory, getKalshiBook, getPolyBook, getPolyMarket, getSpot, purchaseCost, windowStart, WINDOW_MS } from './marketData'
import type { Ask, FeeSchedule, Point, Venue } from './marketData'
import { useMarketFeed } from './useMarketFeed'
import Rally from './Rally'
import { getFills, windowFlow, type Fill } from './rallyData'
import TradingViewChart from './TradingViewChart'
import { usd, utc } from './format'
import './btc.css'

const fresh = (time: number, now: number) => time >= now - 20_000 && time <= now + 2_000
const fmtDay = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })
const fmtCents = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const fmtSize = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const emptyFills: Fill[] = []
const venues: Venue[] = ['Kalshi', 'Polymarket']

function VenueRow({ name, line, up, down, shares, fee, now, failed }: {
  name: Venue; line: number | null; up?: Ask | null; down?: Ask | null
  shares: number; fee: FeeSchedule | null; now: number; failed: boolean
}) {
  const seen = [up?.time, down?.time].filter((time): time is number => time !== undefined)
  const lastSeen = seen.length ? Math.max(...seen) : null
  let status = failed ? 'Feed unavailable · retrying' : up === null || down === null ? 'No posted ask' : 'Awaiting quotes'
  if (lastSeen) status = fresh(lastSeen, now) ? new Date(lastSeen).toISOString().slice(11, 19) + ' UTC' : 'Quote expired'
  const sides = [up, down].map(raw => {
    const ask = raw && fresh(raw.time, now) ? raw : null
    const cost = purchaseCost(name, ask, shares, fee)
    const total = cost !== null ? usd(cost) : ask && ask.minimum > shares ? 'Below minimum' : ask && ask.size < shares ? 'Low depth' : '—'
    return { ask, total }
  })
  return <tr>
    <th scope="row"><strong>{name}</strong><small>{status}</small><small className="btc-narrow">Line {line === null ? 'pending' : usd(line)}</small></th>
    <td className="btc-wide">{line === null ? 'Pending' : usd(line)}</td>
    {sides.map(({ask, total}, i) => <td key={i}>
      <strong>{ask ? fmtCents.format(ask.price * 100) + '¢' : '—'}</strong>
      {ask && <small>{fmtSize.format(ask.size)} shares</small>}
      <small className="btc-narrow">{total} total</small>
    </td>)}
    {sides.map(({total}, i) => <td key={i} className="btc-wide">{total}</td>)}
  </tr>
}

function MarketWindow({ start, now, interval, setCandleInterval, threshold, setThreshold, venue, setVenue, shares, setShares }: {
  interval: 1 | 15; setCandleInterval: (value: 1 | 15) => void; threshold: number; setThreshold: (value: number) => void
  start: number; now: number; venue: Venue; setVenue: (v: Venue) => void
  shares: number; setShares: (n: number) => void
}) {
  const spot = useMarketFeed(getSpot, 4000)
  const candles = useMarketFeed(useCallback((s: AbortSignal) => getCandles(start, interval, s), [start, interval]), 20_000)
  const poly = useMarketFeed(useCallback((s: AbortSignal) => getPolyMarket(start, s), [start]), 12_000)
  const kalshi = useMarketFeed(useCallback((s: AbortSignal) => getKalshi(start, s), [start]), 5000)
  const upToken = poly.data?.up, downToken = poly.data?.down
  const ticker = kalshi.data?.ticker
  const kalshiHistory = useMarketFeed(useCallback((s: AbortSignal) => getKalshiAskHistory(ticker, start, s), [ticker, start]), 30_000)
  const observed = useRef(new Map<number, Point>())
  const up = useMarketFeed(useCallback(async (signal: AbortSignal) => {
    const book = await getPolyBook(upToken, signal)
    const ask = book?.asks[0]
    if (!signal.aborted && ask && ask.time >= start && ask.time < start + WINDOW_MS && fresh(ask.time, Date.now())) {
      observed.current.set(Math.floor(ask.time / 60_000), { time: ask.time, price: ask.price })
    }
    return { book, ask, history: [...observed.current.values()] }
  }, [upToken, start]), 5000)
  const down = useMarketFeed(useCallback((s: AbortSignal) => getPolyBook(downToken, s), [downToken]), 5000)
  const kalshiBook = useMarketFeed(useCallback((s: AbortSignal) => getKalshiBook(ticker,s),[ticker]), 4000)
  const kBook = kalshiBook.data
  const kUp = kBook && fresh(kBook.time,now) ? kBook.asks[0] ?? null : kalshi.data?.up
  const kDown = kBook && fresh(kBook.time,now) ? kBook.downAsks[0] ?? null : kalshi.data?.down
  const market = venue === 'Kalshi' ? ticker : poly.data?.condition
  const tapes = useRef(new Map<string,Map<string,Fill>>())
  const tape = useMarketFeed(useCallback(async (signal: AbortSignal) => {
    if (!market) return null
    const batch = await getFills(venue, market, start, signal)
    const records = tapes.current.get(market) ?? new Map<string,Fill>()
    if (!signal.aborted) {
      batch.forEach(t => records.set(t.id,t))
      tapes.current.set(market,records)
    }
    return { fills: [...records.values()].sort((a,b) => b.time-a.time || b.value-a.value), time: Date.now() }
  }, [venue, market, start]), 6000)
  const observations = tape.data?.fills ?? emptyFills
  const largeFills = useMemo(() => observations.filter(t=>t.value >= threshold), [observations, threshold])
  const flow = useMemo(() => windowFlow(observations, start, threshold), [observations, start, threshold])
  const line = (venue === 'Polymarket' ? poly : kalshi).data?.line ?? null
  const latest = spot.data && spot.data.time >= start && spot.data.time < start + WINDOW_MS ? spot.data : null
  const live = latest && fresh(latest.time, now)
  const gap = live && line !== null ? latest.price - line : null
  const seconds = Math.max(0, Math.ceil((start + WINDOW_MS - now) / 1000))
  const remaining = Math.floor(seconds / 60).toString().padStart(2, '0') + ':' + (seconds % 60).toString().padStart(2, '0')
  return <section className="btc-page">
    <header className="btc-title">
      <div><h1>Bitcoin Up or Down</h1><p>15-minute contract <span>·</span> {fmtDay.format(start)}, {utc(start)}–{utc(start + WINDOW_MS)} UTC</p></div>
      <div className="btc-actions"><a href="#rally" onClick={e=>{e.preventDefault(); document.getElementById('rally')?.scrollIntoView()}}>Rally ↓</a><div className="btc-line-picker" role="group" aria-label="Venue for price to beat">
        {venues.map(v => <button key={v} aria-label={'Show ' + v + ' price to beat'} aria-pressed={venue === v} onClick={() => setVenue(v)}>{v}</button>)}
      </div></div>
    </header>
    <dl className="btc-stats">
      <div><dt>Coinbase spot</dt><dd>{latest ? usd(latest.price) : '—'}</dd><small className={'btc-health' + (live ? ' live' : '')}>{live ? 'Live price' : latest ? 'Stale price' : spot.failed ? 'Feed unavailable' : 'Connecting'}</small></div>
      <div><dt>Price to beat</dt><dd>{line === null ? '—' : usd(line)}</dd><small>{line === null && venue === 'Kalshi' ? kalshi.failed ? 'Kalshi feed unavailable' : 'Awaiting Kalshi strike' : venue + ' opening line'}</small></div>
      <div><dt>Distance to line</dt><dd className={gap === null || gap === 0 ? '' : gap > 0 ? 'btc-rise' : 'btc-fall'}>{gap === null ? '—' : (gap > 0 ? '+' : gap < 0 ? '−' : '') + usd(Math.abs(gap))}</dd><small>{gap === null ? 'Awaiting comparison' : gap === 0 ? 'At opening line' : gap > 0 ? 'Above opening line' : 'Below opening line'}</small></div>
      <div><dt>Time to close</dt><dd>{remaining}</dd><small>Closes {utc(start + WINDOW_MS)} UTC</small></div>
    </dl>
    <section className="btc-chart-section" aria-label="Bitcoin price indicator">
      <header className="btc-section-head"><h2><CandlestickChart size={17} aria-hidden="true"/> BTC / USD <span className="btc-instrument">Coinbase · {interval}m</span></h2>
        <span className="btc-contract-id">{venue === 'Kalshi' ? ticker ?? (kalshi.failed ? 'Kalshi feed unavailable · retrying' : 'Kalshi · finding contract') : 'Polymarket · BTC 15m'}</span>
      </header>
      <TradingViewChart interval={interval} setInterval={setCandleInterval} now={now} start={start} candles={candles.data} spot={live ? latest : null} line={line} venue={venue}
        history={venue === 'Kalshi' ? kalshiHistory.data : up.data?.history}
        fills={largeFills} flow={flow} tradeTime={tape.data?.time} tradesFailed={tape.failed} ask={venue === 'Kalshi' ? kUp : up.data?.ask}
        failed={candles.failed} bookFailed={venue === 'Kalshi' ? kalshi.failed || kalshiHistory.failed : poly.failed || up.failed}/>
    </section>
    <Rally key={venue} venue={venue} start={start} line={line} fills={largeFills} flow={flow} updated={tape.data?.time} failed={tape.failed}
      threshold={threshold} setThreshold={setThreshold} book={venue === 'Kalshi' ? kBook : up.data?.book} now={now}
      bookFailed={venue === 'Kalshi' ? kalshiBook.failed : up.failed}/>
    <section className="btc-market-section" aria-labelledby="btc-quote-title">
      <header className="btc-section-head"><h2 id="btc-quote-title">Venue comparison</h2>
        <label className="btc-size">Order size <select value={shares} onChange={e => setShares(Number(e.target.value))}>{[5,25,100].map(n => <option key={n} value={n}>{n} shares</option>)}</select></label>
      </header>
      <table className="btc-quote-table" aria-label="Venue prices and estimated costs including fees">
        <thead><tr><th scope="col">Venue</th><th scope="col" className="btc-wide">Price to beat</th><th scope="col">Up ask</th><th scope="col">Down ask</th><th scope="col" className="btc-wide">Up incl. fee</th><th scope="col" className="btc-wide">Down incl. fee</th></tr></thead>
        <tbody>
          <VenueRow name="Polymarket" line={poly.data?.line ?? null} up={up.data?.ask} down={down.data?.asks[0]} shares={shares} fee={poly.data?.fee ?? null} now={now} failed={poly.failed || up.failed || down.failed}/>
          <VenueRow name="Kalshi" line={kalshi.data?.line ?? null} up={kUp} down={kDown} shares={shares} fee={null} now={now} failed={kalshi.failed}/>
        </tbody>
      </table>
      <details className="btc-notes"><summary><ChevronDown size={14}/> Pricing and settlement</summary>
        <p>Coinbase supplies the spot price and one-minute candles. Polymarket settles against Chainlink. Kalshi uses the final 60-second BRTI average.</p>
        <p>Each total uses the selected order size at the best ask, including the estimated taker fee. Kalshi totals use direct-member fees. Quotes expire after 20 seconds.</p>
      </details>
    </section>
  </section>
}

export default function BtcMarketPage() {
  const [now, setNow] = useState(Date.now)
  const [interval, setCandleInterval] = useState<1 | 15>(1)
  const [threshold, setThreshold] = useState(1000)
  const [venue, setVenue] = useState<Venue>('Kalshi')
  const [shares, setShares] = useState(5)
  useEffect(() => {
    const update = () => setNow(Date.now())
    const timer = setInterval(update, 1000)
    document.addEventListener('visibilitychange', update)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', update) }
  }, [])
  const start = windowStart(now)
  return <MarketWindow key={start} interval={interval} setCandleInterval={setCandleInterval} threshold={threshold} setThreshold={setThreshold} start={start} now={now} venue={venue} setVenue={setVenue} shares={shares} setShares={setShares}/>
}
