import { useEffect, useMemo, useRef, useState } from 'react'
import { CandlestickSeries, ColorType, CrosshairMode, LineSeries, LineStyle, createChart } from 'lightweight-charts'
import type { MouseEventParams, Time, UTCTimestamp } from 'lightweight-charts'
import type { Candle, Point, Venue } from './marketData'
import { WINDOW_MS, windowStart } from './marketData'
import { calculateMomentum, type ContractReading } from './momentum'
import { marketOverlay } from './chartOverlay'
import { usd, utc } from './format'

const minute = 60_000
const stamp = (ms: number) => (ms / 1000) as UTCTimestamp
const emptyBars: Candle[] = []
const emptyReadings: ContractReading[] = []
const lineOptions = { lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false }

function makeChart(container: HTMLDivElement) {
  const chart = createChart(container, {
    autoSize: true, layout: { background: { type: ColorType.Solid, color: '#0b0e13' }, textColor: '#aab1b8', attributionLogo: true, fontSize: 11 },
    grid: { vertLines: { visible: false }, horzLines: { color: '#20252b' } },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: .14, bottom: .14 } },
    timeScale: { timeVisible: true, secondsVisible: false, minBarSpacing: 2, borderColor: '#2a3036' },
    crosshair: { mode: CrosshairMode.Normal }, handleScroll: { vertTouchDrag: false },
    localization: { locale: 'en-US', timeFormatter: (t: number) => utc(t * 1000) + ' UTC' },
  })
  const candles = chart.addSeries(CandlestickSeries, { upColor: '#46975d', downColor: '#bc5451', wickUpColor: '#68bc7f', wickDownColor: '#e4786f', borderVisible: false, priceLineStyle: LineStyle.Dotted })
  const slow = chart.addSeries(LineSeries, { ...lineOptions, lineVisible: false })
  const fast = chart.addSeries(LineSeries, { ...lineOptions, lineVisible: false })
  const opening = chart.addSeries(LineSeries, { ...lineOptions, color: '#d5af72', lineWidth: 1, lineStyle: LineStyle.Dashed })
  return { chart, candles, slow, fast, opening, overlay: marketOverlay(chart, candles) }
}

export default function TradingViewChart({ interval, setInterval, start, candles, readings = emptyReadings, signalFailed, spot, line, venue, failed }: {
  interval: 1 | 15; setInterval: (value: 1 | 15) => void; start: number; candles?: { bars: Candle[]; asOf: number }
  readings?: ContractReading[]; signalFailed: boolean
  spot: Point | null; line: number | null; venue: Venue; failed: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const engine = useRef<ReturnType<typeof makeChart> | null>(null)
  const bars = candles?.bars ?? emptyBars
  const step = interval * minute
  // Previous Supertrend overlay is disabled. The displayed ribbon uses closed-candle EMAs.
  const studies = useMemo(() => calculateMomentum(bars, candles?.asOf ?? 0, interval), [bars, candles?.asOf, interval])
  const signal = readings.find(r => r.start === start)?.signal
  const [selectedTime, setSelectedTime] = useState<number | null>(null)
  const selected = selectedTime === null ? null : studies.find(b => b.time === selectedTime)
  const inspected = selected && readings.find(r => r.start === windowStart(selected.time))
  const ready = bars.length > 0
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
    api.fast.setData(studies.map(b => ({ time: stamp(b.time), value: b.fast })))
    api.slow.setData(studies.map(b => ({ time: stamp(b.time), value: b.slow })))
    api.overlay.setMomentum(studies, true)
  }, [bars, studies])
  useEffect(() => {
    engine.current?.overlay.setReadings(readings)
  }, [readings])
  useEffect(() => {
    const api = engine.current
    if (!api) return
    const select = (event: MouseEventParams<Time>) => {
      if (typeof event.time !== 'number') return
      const time = event.time * 1000
      if (studies.some(b => b.time === time)) setSelectedTime(time)
    }
    api.chart.subscribeClick(select)
    return () => api.chart.unsubscribeClick(select)
  }, [studies])
  useEffect(() => {
    const bar = bars.at(-1)
    if (!bar || !spot || spot.time < bar.time || spot.time >= bar.time + step || spot.time < (candles?.asOf ?? 0)) return
    engine.current?.candles.update({ time: stamp(bar.time), open: bar.open, high: Math.max(bar.high, spot.price), low: Math.min(bar.low, spot.price), close: spot.price })
  }, [bars, candles?.asOf, spot, step])
  useEffect(() => {
    const api = engine.current
    if (!api) return
    api.overlay.setMarket({ start, venue, line, interval })
    api.opening.setData(Array.from({ length: 15 / interval + 1 }, (_, i) => {
      const time = stamp(start + i * step)
      return line === null ? { time } : { time, value: line }
    }))
  }, [start, venue, line, interval, step])
  useEffect(() => {
    if (ready) engine.current?.chart.timeScale().setVisibleRange({ from: stamp(start + WINDOW_MS - 30 * step), to: stamp(start + WINDOW_MS) })
  }, [ready, start, step])
  return <section className="btc-chart-section" aria-label="Bitcoin momentum chart">
    <header className="btc-chart-head"><div><h2>15-minute signal</h2>
      <div className="btc-reading"><strong className={'btc-signal ' + (signal?.toLowerCase() ?? 'wait')}>{signal ?? (signalFailed ? 'Delayed' : 'Pending')}</strong>
        <span>{signal ? 'Until ' + utc(start + WINDOW_MS) + ' UTC' : 'Awaiting the ' + utc(start) + ' UTC close'}</span></div></div>
      <div className="btc-range" role="group" aria-label="Candle interval">{([1, 15] as const).map(n =>
        <button type="button" key={n} aria-pressed={interval === n} onClick={() => { setSelectedTime(null); setInterval(n) }}>{n}m</button>)}</div></header>
    <div className="btc-canvas-wrap"><div className="btc-tv-canvas" ref={host} role="img" aria-label={interval + '-minute Bitcoin candles with signals at each 15-minute contract open'} />
      {!ready && <div className="btc-empty">{failed ? 'Bitcoin price data is unavailable.' : 'Loading prices…'}</div>}</div>
    {selected && <div className="btc-selected"><span>{utc(selected.time + step)} UTC close · {usd(selected.close)} · 15m signal {inspected?.signal ?? 'unavailable'}</span><button type="button" onClick={() => setSelectedTime(null)}>Close</button></div>}

  </section>
}
