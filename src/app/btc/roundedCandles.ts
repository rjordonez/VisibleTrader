import type { IChartApi, IPrimitivePaneRenderer, ISeriesApi, UTCTimestamp } from 'lightweight-charts'
import type { Candle } from './marketData'

// Keep the native OHLC series for autoscaling, crosshairs and price labels;
// draw only its bodies and wicks here so their corners can be rounded.
export function roundedCandles(chart: IChartApi, series: ISeriesApi<'Candlestick'>) {
  let bars: Candle[] = []
  let visible = true
  let repaint: (() => void) | undefined
  const renderer: IPrimitivePaneRenderer = {
    draw(target) {
      if (!visible) return
      target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
        const scale = chart.timeScale()
        const spacing = scale.options().barSpacing
        const width = Math.max(1, spacing * .7)
        ctx.save()
        ctx.lineCap = 'round'
        for (const bar of bars) {
          const x = scale.timeToCoordinate((bar.time / 1000) as UTCTimestamp)
          if (x === null || x < -width || x > mediaSize.width + width) continue
          const open = series.priceToCoordinate(bar.open), close = series.priceToCoordinate(bar.close)
          const high = series.priceToCoordinate(bar.high), low = series.priceToCoordinate(bar.low)
          if (open === null || close === null || high === null || low === null) continue
          const rising = bar.close >= bar.open
          ctx.strokeStyle = rising ? '#38e77b' : '#ff454b'
          ctx.lineWidth = Math.max(1, Math.min(2.5, width * .12))
          ctx.beginPath(); ctx.moveTo(x, high); ctx.lineTo(x, low); ctx.stroke()
          const height = Math.max(2, Math.abs(close - open))
          ctx.fillStyle = rising ? '#28cd66' : '#ff454b'
          ctx.beginPath()
          ctx.roundRect(x - width / 2, Math.min(open, close), width, height, Math.min(7, width * .3, height / 2))
          ctx.fill()
        }
        ctx.restore()
      })
    },
  }
  series.attachPrimitive({
    attached: ({ requestUpdate }) => { repaint = requestUpdate },
    paneViews: () => [{ zOrder: () => 'normal' as const, renderer: () => renderer }],
  })
  return {
    setData(value: Candle[]) { bars = value; repaint?.() },
    update(value: Candle) { bars = bars.map(bar => bar.time === value.time ? value : bar); repaint?.() },
    setVisible(value: boolean) { visible = value; repaint?.() },
  }
}
