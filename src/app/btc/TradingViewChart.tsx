import { useEffect, useMemo, useRef, useState } from 'react'
import { AreaSeries, CandlestickSeries, ColorType, CrosshairMode, HistogramSeries, LineSeries, LineStyle,
  createChart, createSeriesMarkers } from 'lightweight-charts'
import type { MouseEventParams, SeriesMarker, Time, UTCTimestamp } from 'lightweight-charts'
import type { Ask, Candle, Point, Venue } from './marketData'
import { WINDOW_MS } from './marketData'
import { calculateMomentum } from './momentum'
import { isUpFlow, type Fill, type WindowFlow } from './rallyData'
import { marketOverlay } from './chartOverlay'
import { usd, utc } from './format'

const bull = '#22c9db', bear = '#fa5089', gold = '#d5af72', blue = '#85b4fc'
const minute = 60_000
const stamp = (ms: number) => (ms / 1000) as UTCTimestamp
const emptyBars: Candle[] = []
const lineOptions = { lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false }
const cents = (v: number) => Number((v * 100).toFixed(2)) + '¢'

function makeChart(container: HTMLDivElement) {
  const chart = createChart(container, {
    autoSize: true,
    layout: { background: { type: ColorType.Solid, color: '#101119' }, textColor: '#afb5c0',
      attributionLogo: true, fontSize: 11, panes: { separatorColor: '#363c44' } },
    grid: { vertLines: { color: '#1e2328' }, horzLines: { color: '#24292f' } },
    rightPriceScale: { borderColor: '#33383d', scaleMargins: { top: .12, bottom: .20 } },
    timeScale: { timeVisible: true, secondsVisible: false, minBarSpacing: 2, borderColor: '#33383d' },
    crosshair: { mode: CrosshairMode.Normal },
    localization: { locale: 'en-US', timeFormatter: (t: number) => utc(t * 1000) + ' UTC' },
    handleScroll: { vertTouchDrag: false },
  })
  const candles = chart.addSeries(CandlestickSeries, { upColor: bull, downColor: bear, borderVisible: false,
    wickUpColor: bull, wickDownColor: bear, priceLineStyle: LineStyle.Dotted })
  const signals = createSeriesMarkers(candles, [], {autoScale:true})
  const volume = chart.addSeries(HistogramSeries, { ...lineOptions, priceScaleId: 'volume', priceFormat: { type: 'volume' } })
  volume.priceScale().applyOptions({ scaleMargins: { top: .89, bottom: 0 } })
  const slow = chart.addSeries(LineSeries, { ...lineOptions, lineVisible: false })
  const fast = chart.addSeries(LineSeries, { ...lineOptions, lineVisible: false })
  const opening = chart.addSeries(LineSeries, { ...lineOptions, color: gold, lineWidth: 1, lineStyle: LineStyle.Dashed })
  const contract = chart.addSeries(AreaSeries, { lineColor: blue, topColor: 'rgba(112,166,248,.2)', bottomColor: 'rgba(112,166,248,0)', relativeGradient: true, priceLineVisible: false, lastValueVisible: true,
    lineWidth: 2, pointMarkersVisible: true, pointMarkersRadius: 2, priceFormat: { type: 'custom', formatter: cents, minMove: .001 } }, 1)
  const prints = chart.addSeries(LineSeries, { ...lineOptions, lineVisible: false, pointMarkersVisible: true,
    pointMarkersRadius: 3, priceFormat: {type: 'custom', formatter: cents, minMove: .001} }, 1)
  const printMarkers = createSeriesMarkers(prints, [], {autoScale:false})
  contract.priceScale().applyOptions({ scaleMargins: { top: .22, bottom: .18 } })
  chart.panes()[0].setStretchFactor(3.7)
  const overlay = marketOverlay(chart, candles)
  return { chart, candles, volume, opening, contract, fast, slow, signals, overlay, prints, printMarkers }
}

function CandleFlow({ flow, time, start, interval, selected, venue, delayed, updated }: {
  flow: WindowFlow; time: number; start: number; interval: 1 | 15; selected: boolean; venue: Venue; delayed: boolean; updated?: number
}) {
  const inside = time >= start && time < start + WINDOW_MS
  const bucket = inside ? interval === 15 ? flow.total : flow.minutes[(time - start) / minute] : undefined
  const value = bucket ? bucket.up + bucket.down : 0
  const upPct = bucket && value > 0 ? Math.round(1000 * bucket.up / value) / 10 : null
  return <section className="btc-candle-flow" aria-label={venue + ' contract trade flow'}>
    <h3>{venue} trade flow</h3>
    <small>{selected ? 'Selected' : 'Current'} {interval}m candle · {utc(time)} UTC</small>
    {bucket && upPct !== null ? <>
      <div className="btc-candle-split"><span>Up <b>{upPct}%</b></span><span><b>{Number((100-upPct).toFixed(1))}%</b> Down</span></div>
      <div className="btc-direction-bar" aria-hidden="true"><i style={{width: upPct+'%'}}/></div>
      <p>{usd(value)} across {bucket.count.toLocaleString('en-US')} observed {bucket.count === 1 ? 'trade' : 'trades'}</p>
    </> : <p>{!inside ? 'Outside this contract’s window.' : delayed ? 'Trade feed delayed.' : !updated || updated < time ? 'Waiting for this candle’s trades.' : 'No trades observed in this candle.'}</p>}
    {inside && delayed && value > 0 && <small>Feed delayed · last checked {updated && utc(updated)} UTC</small>}
  </section>
}

export default function TradingViewChart({ now, interval, setInterval, start, candles, spot, line, venue, history, ask, fills, flow, tradeTime, tradesFailed, failed, bookFailed }: {
  now: number; interval: 1 | 15; setInterval: (value: 1 | 15) => void; start: number; candles?: { bars: Candle[]; asOf: number }; spot: Point | null; line: number | null; venue: Venue
  fills: Fill[]; flow: WindowFlow; tradeTime?: number; tradesFailed: boolean; history?: Point[]; ask?: Ask | null; failed: boolean; bookFailed: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const engine = useRef<ReturnType<typeof makeChart> | null>(null)
  const bars = candles?.bars ?? emptyBars
  // Previous indicator, disabled: calculateStudies(bars, candles?.asOf ?? 0, interval)
  const studies = useMemo(() => calculateMomentum(bars, candles?.asOf ?? 0, interval), [bars, candles?.asOf, interval])
  const step = interval * minute
  const [range, setRange] = useState(60)
  const [smoothRibbon, setSmoothRibbon] = useState(true)
  const [selection, setSelection] = useState<{ time: number; interval: number } | null>(null)
  const selected = selection?.interval === interval ? studies.find(bar => bar.time === selection.time) : undefined
  const latest = studies.at(-1)
  const lastTurn = studies.findLast(b => b.changed && b.signal !== 'Wait')
  const studyStale = !!latest && now - latest.time - step > 2 * step
  const lastAsk = ask && ask.time >= start && ask.time < start + WINDOW_MS && now - ask.time < 20_000 ? ask : null
  const ready = bars.length > 0
  const reading = selected ?? latest
  const readIndex = reading ? studies.indexOf(reading) : -1
  const distance = spot && line !== null ? spot.price - line : null
  const nextClose = Math.floor(now / step) * step + step
  useEffect(() => {
    if (!host.current) return
    const api = makeChart(host.current)
    engine.current = api
    return () => { api.chart.remove(); engine.current = null }
  }, [])
  useEffect(() => {
    const api = engine.current
    if (!api) return
    api.candles.setData(bars.map(b => ({ ...b, time: stamp(b.time) })))
    api.volume.setData(bars.map(b => ({ time: stamp(b.time), value: b.volume, color: b.close >= b.open ? '#254b42' : '#57333e' })))
    api.fast.setData(studies.map(b => ({time: stamp(b.time), value: b.fast})))
    api.slow.setData(studies.map(b => ({time: stamp(b.time), value: b.slow})))
    const markers: SeriesMarker<Time>[] = []
    for (const bar of studies) {
      if (!bar.changed || bar.signal === 'Wait') continue
      const buy = bar.signal === 'Buy'
      markers.push({time:stamp(bar.time), position:buy ? 'belowBar' : 'aboveBar', shape:buy ? 'arrowUp' : 'arrowDown',
        color:buy ? bull : bear, text:bar.signal.toUpperCase(), size:.7})
    }
    const last = studies.at(-1)
    if (last?.signal === 'Wait') markers.push({time:stamp(last.time), position:'aboveBar', shape:'square', color:'#b1bac9', text:'WAIT', size:.45})
    api.signals.setMarkers(markers)
  }, [bars, studies])
  // Previous Supertrend overlay: engine.current?.overlay.setStudy(supertrendBars, smoothRibbon)
  useEffect(() => { engine.current?.overlay.setMomentum(studies, smoothRibbon) }, [studies, smoothRibbon])
  useEffect(() => {
    const api = engine.current
    if (!api) return
    const selectBar = (event: MouseEventParams<Time>) => {
      if (event.paneIndex !== 0 || typeof event.time !== 'number') return
      const time = event.time * 1000
      if (studies.some(bar => bar.time === time)) setSelection({ time, interval })
    }
    api.chart.subscribeClick(selectBar)
    return () => api.chart.unsubscribeClick(selectBar)
  }, [studies, interval])
  useEffect(() => {
    const bar = bars.at(-1)
    if (!bar || !spot || spot.time < bar.time || spot.time >= bar.time + step || spot.time < (candles?.asOf ?? 0)) return
    engine.current?.candles.update({ time: stamp(bar.time), open: bar.open,
      high: Math.max(bar.high, spot.price), low: Math.min(bar.low, spot.price), close: spot.price })
  }, [bars, candles?.asOf, spot, step])
  useEffect(() => {
    engine.current?.overlay.setMarket({ start, venue, line, interval })
    engine.current?.opening.setData(Array.from({length: 15 / interval + 1}, (_, i) => {
      const time = stamp(start + i * step)
      return line === null ? { time } : { time, value: line }
    }))
  }, [start, line, interval, step, venue])
  useEffect(() => {
    const samples = new Map<number, number>()
    for (const p of history ?? []) {
      if (p.time >= start && p.time < start + WINDOW_MS) samples.set(Math.floor(p.time / step) * step, p.price)
    }
    if (lastAsk) samples.set(Math.floor(lastAsk.time / step) * step, lastAsk.price)
    const points = [...samples.entries()].sort(([a], [b]) => a - b)
    engine.current?.contract.setData(points.map(([t, value], i) => {
      // Lightweight Charts paints each segment with its starting point’s style.
      const gap = i + 1 < points.length && points[i + 1][0] - t > step
      return gap ? { time: stamp(t), value, lineColor: 'transparent', topColor: 'transparent', bottomColor: 'transparent' }
        : { time: stamp(t), value }
    }))
  }, [history, lastAsk, start, step])
  useEffect(() => {
    const api = engine.current
    if (!api) return
    const largest = new Map<number, Fill>()
    for (const trade of fills) {
      const t = Math.floor(trade.time/step)*step
      if (trade.value > (largest.get(t)?.value ?? 0)) largest.set(t,trade)
    }
    const sorted = [...largest.entries()].sort(([a],[b]) => a-b)
    api.prints.setData(sorted.map(([t,f]) => ({time:stamp(t), value:f.outcome === 'Up' ? f.price : 1-f.price,
      color:isUpFlow(f) ? bull : bear})))
    // One execution per candle keeps the tape readable at both zoom levels.
    api.printMarkers.setMarkers(sorted.map(([t,f]): SeriesMarker<Time> => {
      const rising = isUpFlow(f)
      return {time:stamp(t), color:rising ? bull : bear, position:'inBar', shape:'circle', size:.6}
    }))
  }, [fills, step])
  useEffect(() => {
    if (ready) engine.current?.chart.timeScale().setVisibleRange({ from: stamp(start + WINDOW_MS - (interval === 15 && range === 15 ? 16 : range) * step), to: stamp(start + WINDOW_MS) })
  }, [start, range, ready, step, interval])
  const source = venue === 'Kalshi' ? 'Exchange minute closes' : 'Observed since page opened'
  return <>
    <div className="btc-study-tools">
      <div className="btc-legend"><span><i className="btc-trend-key"/>Momentum ribbon · EMA 5 / 13</span>
        <span><i className="btc-line-key"/>{venue} line {line === null ? 'pending' : usd(line)}</span></div>
      <div className="btc-toolbar-controls"><label className="btc-smooth"><input type="checkbox" checked={smoothRibbon} onChange={e => setSmoothRibbon(e.target.checked)}/>Smooth ribbon</label><div className="btc-range" role="group" aria-label="Candle interval">{([1,15] as const).map(n =>
        <button key={n} aria-pressed={interval === n} onClick={() => setInterval(n)}>{n}m</button>)}</div>
      <div className="btc-range" role="group" aria-label="Visible chart range">{[15,60,120].map(n =>
        <button key={n} aria-pressed={range === n} onClick={() => setRange(n)}>{interval === 15 ? (n === 15 ? '4h' : n / 4 + 'h') : n === 15 ? 'Contract' : n / 60 + 'h'}</button>)}</div></div>
    </div>
    <div className="btc-analysis">
      <div className="btc-canvas-wrap">
        <div className="btc-tv-canvas" ref={host} role="img" aria-label={'TradingView ' + interval + '-minute BTC candles, momentum ribbon and ' + venue + ' Up ask in cents'}/>
        {!ready && <div className="btc-empty">{failed ? 'Coinbase candles unavailable' : 'Loading Coinbase candles…'}</div>}
        <div className="btc-candle-read">
          <div><strong>{selected ? 'Selected candle' : 'Last closed candle'}{reading && ' · ' + utc(reading.time + step) + ' UTC'}</strong>
            <span>{reading ? 'Closed at ' + usd(reading.close) + ' · ' + reading.signal.toUpperCase() : 'Waiting for a completed candle'}</span>
            {!selected && <small>Tap a closed candle to inspect it.</small>}
          </div>
          <div className="btc-candle-controls">
            <button type="button" aria-label="Inspect previous closed candle" disabled={readIndex <= 0} onClick={() => setSelection({time:studies[readIndex - 1].time, interval})}>‹</button>
            <button type="button" aria-label="Inspect next closed candle" disabled={readIndex < 0 || readIndex >= studies.length-1} onClick={() => setSelection({time:studies[readIndex + 1].time, interval})}>›</button>
            {selected && <button type="button" onClick={() => setSelection(null)}>Latest</button>}
          </div>
        </div>
      </div>
      <aside className="btc-study-panel" aria-label="Indicator readings">
        <div className="btc-market-read"><h3>Momentum signal</h3>
          <strong className={latest && !studyStale ? latest.signal === 'Buy' ? 'btc-rise' : latest.signal === 'Sell' ? 'btc-fall' : '' : ''}>{!latest ? 'Waiting for candles' : studyStale ? 'Candle feed delayed' : latest.signal.toUpperCase()}</strong>
          <p>{distance === null ? 'Waiting for fresh spot and opening prices.' : distance === 0 ? 'Coinbase spot is on the gold opening line.' : 'Coinbase spot is ' + usd(Math.abs(distance)) + (distance > 0 ? ' above ' : ' below ') + venue + '’s gold opening line.'}</p>
          {latest && !studyStale && <p>{latest.signal === 'Wait' ? 'The two averages are close together.' : latest.signal === 'Buy' ? 'The fast average is above the slow average.' : 'The fast average is below the slow average.'} Next close {utc(nextClose)} UTC.</p>}
        </div>
        <CandleFlow flow={flow} time={selected?.time ?? nextClose-step} start={start} interval={interval} selected={!!selected} venue={venue}
          updated={tradeTime} delayed={tradesFailed || (tradeTime !== undefined && now-tradeTime > 20_000)}/>
        <small className="btc-bar-time">{latest ? (studyStale ? 'Stale · ' : 'Bar close · ') + utc(latest.time + step) + ' UTC' : 'Awaiting closed bars'}</small>
        <dl>
          <div><dt>Fast EMA (5)</dt><dd>{latest ? usd(latest.fast) : '—'}</dd></div>
          <div><dt>Slow EMA (13)</dt><dd>{latest ? usd(latest.slow) : '—'}</dd></div>
          <div><dt>Last Buy / Sell</dt><dd>{lastTurn ? utc(lastTurn.time + step) + ' UTC' : '—'}</dd></div>
          <div><dt>ATR (10)</dt><dd>{latest ? usd(latest.atr) : '—'}</dd></div>
          <div><dt>RSI (14)</dt><dd>{latest?.rsi?.toFixed(1) ?? '—'}</dd></div>
          <div><dt>Relative volume</dt><dd>{latest?.relativeVolume != null ? latest.relativeVolume.toFixed(2) + '×' : '—'}</dd></div>
        </dl>
        <div className="btc-ask-summary"><h3>{venue} Up ask</h3><strong>{lastAsk ? cents(lastAsk.price) : '—'}</strong>
          <small>{bookFailed ? 'Feed delayed' : source}</small>
        </div>
      </aside>
    </div>
    <details className="btc-study-notes btc-notes"><summary>How to read the indicator</summary>
      <p>Trade flow splits the observed contract dollars in the current or selected candle. Buys of Up and sells of Down count toward Up. Buys of Down and sells of Up count toward Down. All observed trade sizes count.</p>
      <p>The ribbon fills the space between the 5- and 13-candle exponential moving averages of Coinbase BTC closing prices. Buy appears when the fast average is above the slow one by more than one tenth of the 10-candle average true range. Sell uses the same distance below. Wait means the averages are closer together. Signals update on completed candles. Smooth ribbon rounds the drawing between those values.</p>
      <p>RSI measures momentum over 14 closes. Relative volume compares the last closed candle with the preceding 20. The lower pane shows the selected contract’s Up ask in cents. Kalshi supplies historical minute-end asks. At 15m the contract occupies one bar. The colored dots mark the largest qualifying Rally fill per candle at its Up-equivalent execution price. Polymarket history starts with the order books observed on this page.</p>
      <p>Trend changes describe BTC price action. An after-fee trading edge has not been established. <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer">TradingView Lightweight Charts™</a> © 2026 TradingView, Inc.</p>
    </details>
  </>
}
