import type { Coin } from './coins'
import type { ReactNode } from 'react'
import { ArrowDown, ArrowUp, Clock3, CandlestickChart, ChartNoAxesCombined, BookOpen, ArrowLeftRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { AreaSeries, CandlestickSeries, ColorType, CrosshairMode, LineSeries, LineStyle, createChart } from 'lightweight-charts'
import type { MouseEventParams, Time, UTCTimestamp } from 'lightweight-charts'
import type { Candle, Point, Venue, ChartInterval } from './marketData'
import { calculateMomentum } from './momentum'
import type { SignalChange } from './signalHistory'
import type { LivePrediction } from './livePrediction'
import { marketOverlay } from './chartOverlay'
import { roundedCandles } from './roundedCandles'
import { priceUsd, utc } from './format'

const minute = 60_000
const stamp = (ms: number) => (ms / 1000) as UTCTimestamp
const emptyBars: Candle[] = []
const lineOptions = { lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false }

function makeChart(container: HTMLDivElement, precision: number) {
  const chart = createChart(container, {
    autoSize: true, layout: { background: { type: ColorType.Solid, color: '#050506' }, textColor: '#747780', attributionLogo: true, fontSize: 11 },
    grid: { vertLines: { visible: false }, horzLines: { color: '#1b1c20' } },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: .14, bottom: .14 } },
    timeScale: { timeVisible: true, secondsVisible: false, minBarSpacing: 2, borderColor: '#2a3036' },
    crosshair: { mode: CrosshairMode.Normal }, handleScroll: { vertTouchDrag: false },
    localization: { locale: 'en-US', timeFormatter: (t: number) => utc(t * 1000) + ' UTC' },
  })
  const priceFormat = { type:'price' as const, precision, minMove:10 ** -precision }
  const candles = chart.addSeries(CandlestickSeries, { priceFormat, upColor: 'transparent', downColor: 'transparent', wickVisible: false, borderVisible: false, priceLineStyle: LineStyle.Dotted })
  const area = chart.addSeries(AreaSeries, { priceFormat, lineColor:'#13f58a', topColor:'rgba(19,245,138,.22)', bottomColor:'rgba(19,245,138,0)', lineWidth:2, visible:false, priceLineVisible:false, lastValueVisible:false })
  const slow = chart.addSeries(LineSeries, { ...lineOptions, priceFormat, lineVisible: false })
  const fast = chart.addSeries(LineSeries, { ...lineOptions, priceFormat, lineVisible: false })
  return { chart, candles, area, slow, fast, rounded: roundedCandles(chart, candles), overlay: marketOverlay(chart, candles) }
}

export default function TradingViewChart({ coin, interval, setInterval, start, candles, prediction, signalHistory, spot, line, venue, failed, activity, sidebar, tradeFeed }: {
  coin: Coin
  tradeFeed?: ReactNode
  sidebar?: ReactNode
  activity?: (view: 'Trades' | 'Liquidity') => ReactNode
  interval: ChartInterval; setInterval: (value: ChartInterval) => void; start: number; candles?: { bars: Candle[]; asOf: number }
  signalHistory: SignalChange[]
  prediction: LivePrediction
  spot: Point | null; line: number | null; venue: Venue; failed: boolean
}) {
  const usd = (value: number) => priceUsd(value, coin.precision)
  const [view, setView] = useState<'Chart' | 'Order book' | 'Trades'>('Chart')
  const [lineMode, setLineMode] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  const engine = useRef<ReturnType<typeof makeChart> | null>(null)
  // Bumped whenever the chart is (re)created so effects that touch it re-run against the new instance.
  const [chartVersion, setChartVersion] = useState(0)
  const liveBar = useRef<Candle | null>(null)
  const bars = candles?.bars ?? emptyBars
  const step = interval * minute
  // Previous Supertrend overlay is disabled. The displayed ribbon uses closed-candle EMAs.
  const studies = useMemo(() => calculateMomentum(bars, candles?.asOf ?? 0, interval), [bars, candles?.asOf, interval])
  const signal = prediction.direction
  const [selectedTime, setSelectedTime] = useState<number | null>(null)
  const selected = selectedTime === null ? null : bars.find(b => b.time === selectedTime)
  const ready = bars.length > 0
  const latestBarTime = bars.at(-1)?.time
  useEffect(() => {
    if (!host.current) return
    const api = makeChart(host.current, coin.precision)
    engine.current = api
    setChartVersion(v => v + 1)
    // Clear the ref before removing: React runs this cleanup before the cleanups of the
    // effects below, and they must not touch a removed chart ("Object is disposed").
    return () => { engine.current = null; api.chart.remove() }
  }, [coin.precision])
  useEffect(() => {
    const api = engine.current
    if (!api) return
    api.rounded.setData(bars)
    api.candles.setData(bars.map(b => ({ ...b, time: stamp(b.time) })))
    api.area.setData(bars.map(b => ({time:stamp(b.time),value:b.close})))
    api.fast.setData(studies.map(b => ({ time: stamp(b.time), value: b.fast })))
    api.slow.setData(studies.map(b => ({ time: stamp(b.time), value: b.slow })))
    api.overlay.setMomentum(studies, true)
  }, [bars, studies, chartVersion])
  useEffect(() => {
    const api = engine.current
    if (!api) return
    api.area.applyOptions({visible:lineMode})
    api.rounded.setVisible(!lineMode)
  }, [lineMode, chartVersion])
  useEffect(() => {
    const api = engine.current
    if (!api) return
    const select = (event: MouseEventParams<Time>) => {
      if (typeof event.time !== 'number') return
      const time = event.time * 1000
      if (bars.some(b => b.time === time)) setSelectedTime(time)
    }
    api.chart.subscribeClick(select)
    return () => { if (engine.current === api) api.chart.unsubscribeClick(select) }
  }, [bars, chartVersion])
  useEffect(() => { liveBar.current = null }, [interval])
  useEffect(() => {
    const bar = bars.at(-1)
    if (!bar || !spot || spot.time < bar.time || spot.time >= bar.time + step || spot.time < (candles?.asOf ?? 0)) return
    const previous = liveBar.current?.time === bar.time ? liveBar.current : bar
    const updated = { ...bar, high:Math.max(previous.high,bar.high,spot.price), low:Math.min(previous.low,bar.low,spot.price), close:spot.price }
    liveBar.current = updated
    engine.current?.rounded.update(updated)
    engine.current?.area.update({ time:stamp(bar.time),value:spot.price })
    engine.current?.candles.update({ ...updated, time: stamp(bar.time) })
  }, [bars, candles?.asOf, spot, step])
  useEffect(() => {
    const bar = bars.at(-1)
    engine.current?.overlay.setLiveLabel(bar ? {
      time: bar.time, price: spot?.price ?? bar.close, direction: prediction.direction,
    } : null)
  }, [bars, spot, prediction.direction, chartVersion])
  useEffect(() => {
    const api = engine.current
    if (!api) return
    api.overlay.setMarket({ start, venue, line, interval })
  }, [start, venue, line, interval, chartVersion])
  useEffect(() => {
    const api = engine.current
    if (!api || line === null) return
    // A price-only annotation never inserts/removes timestamps on venue changes.
    const target = api.candles.createPriceLine({ price: line, color: '#d5af72',
      lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: 'Target' })
    return () => { if (engine.current === api) api.candles.removePriceLine(target) }
  }, [line, chartVersion])
  useEffect(() => {
    if (!ready || latestBarTime === undefined) return
    const end = latestBarTime + 2 * step
    engine.current?.chart.timeScale().setVisibleRange({ from: stamp(end - (interval < 15 ? 24 : 18) * step), to: stamp(end) })
  }, [ready, latestBarTime, interval, start, step, chartVersion])
  return <section className="btc-chart-section" aria-label={coin.name + ' momentum chart'}>
    <header className="btc-chart-head"><div className="btc-view-tabs">{(['Chart','Order book','Trades'] as const).map(v=><button key={v} aria-pressed={view===v} onClick={()=>setView(v)}>{v==='Chart'?<ChartNoAxesCombined size={15}/>:v==='Order book'?<BookOpen size={15}/>:<ArrowLeftRight size={15}/>}<span>{v}</span></button>)}</div>
      <div className="btc-range" role="group" aria-label="Candle interval">{([1, 3, 5, 15, 30, 60] as const).map(n =>
        <button type="button" key={n} aria-pressed={interval === n} onClick={() => { setSelectedTime(null); setInterval(n) }}>{n === 60 ? '1h' : `${n}m`}</button>)}</div><div className="btc-chart-style"><button aria-label="Line chart" aria-pressed={lineMode} onClick={()=>setLineMode(true)}><ChartNoAxesCombined size={19}/></button><button aria-label="Candlestick chart" aria-pressed={!lineMode} onClick={()=>setLineMode(false)}><CandlestickChart size={19}/></button></div></header>
    <div className="btc-canvas-wrap" style={{display:view==='Chart'?undefined:'none'}}><div className="btc-tv-canvas" ref={host} role="img" aria-label={interval + '-minute ' + coin.name + ' candles with momentum ribbon. Live estimate: ' + prediction.direction} />
      {tradeFeed}
      {!ready && <div className="btc-empty">{failed ? coin.name + ' price data is unavailable.' : 'Loading prices…'}</div>}</div>
    {view !== 'Chart' && <div className="btc-activity-view">{activity?.(view === 'Order book' ? 'Liquidity' : 'Trades')}</div>}
    <aside className="btc-signal-panel"><div><h2>Live estimate</h2>
      <div className="btc-signal-summary"><span className={'btc-panel-icon '+(signal==='Over'?'positive':signal==='Under'?'negative':'')}>{signal==='Over'?<ArrowUp size={26}/>:signal==='Under'?<ArrowDown size={26}/>:<Clock3 size={26}/>}</span><div className="btc-reading"><strong className={'btc-signal ' + (signal === 'Over' ? 'buy' : signal === 'Under' ? 'sell' : 'wait')}>{signal === 'Wait' ? 'Wait' : `Buy ${signal}`}</strong>
        {signal === 'Wait' && <span>{prediction.over === null ? prediction.reason : 'Too close to call'}</span>}</div></div></div>
{sidebar}</aside>
    <details className="btc-history-details" open={selected !== undefined && selected !== null}>
      <summary>Signal history · click a candle for its changes</summary>
      <div className="btc-history-heading"><span>{selected ? `${utc(selected.time)} UTC candle` : `${venue} · recorded changes`}</span>{selected && <button type="button" onClick={() => setSelectedTime(null)}>Show all</button>}</div>
      <div className="btc-history-list">{signalHistory.filter(change => !selected || (change.time >= selected.time && change.time < selected.time + step)).slice().reverse().map(change => <div key={`${change.round}-${change.time}`}><time>{new Date(change.time).toISOString().slice(11,19)} UTC</time><strong className={change.direction.toLowerCase()}>{change.direction}</strong><span>{usd(change.price)}</span></div>)}</div>
      {!signalHistory.some(change => !selected || (change.time >= selected.time && change.time < selected.time + step)) && <p>No recorded changes in this candle.</p>}
    </details>

  </section>
}
