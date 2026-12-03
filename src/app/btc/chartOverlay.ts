import type { IChartApi, IPrimitivePaneRenderer, ISeriesApi, UTCTimestamp } from 'lightweight-charts'
import type { StudyBar } from './studies'
import type { MomentumBar } from './momentum'
import type { LivePrediction } from './livePrediction'
import { type Venue } from './marketData'

const up = '#13f58a', down = '#ff2675'
const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const font = '600 10px system-ui, sans-serif'
type Market = { start: number; venue: Venue; line: number | null; interval: number }

// For equally spaced candles, the harmonic mean gives adjacent curve segments
// a shared slope. A flat step or a change of direction gets a level tangent.
function trailTangent(incoming: number, outgoing: number) {
  return incoming * outgoing > 0 ? 2 * incoming * outgoing / (incoming + outgoing) : 0
}

type RibbonPoint = { x: number; trail: number; mid: number }
type Edge = 'trail' | 'mid'

function segmentSlopes(points: RibbonPoint[], i: number, side: Edge) {
  const a = points[i-1][side], b = points[i][side], change = b - a
  const previous = points[i-2], next = points[i+1]
  return {
    entry: trailTangent(previous ? a - previous[side] : change, change),
    exit: trailTangent(change, next ? next[side] - b : change),
  }
}

function sampleSegment(points: RibbonPoint[], i: number, side: Edge, smooth: boolean) {
  const start = points[i-1][side], change = points[i][side] - start
  if (!smooth) return (t: number) => start + t * change
  const {entry, exit} = segmentSlopes(points,i,side)
  const quadratic = 3*change - 2*entry - exit, cubic = entry + exit - 2*change
  return (t: number) => start + t * (entry + t * (quadratic + t * cubic))
}

function traceEdge(path: Path2D, points: RibbonPoint[], side: Edge, smooth: boolean) {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i]
    if (!smooth) {
      path.lineTo(b.x, b[side])
      continue
    }
    const {entry, exit} = segmentSlopes(points,i,side)
    const third = (b.x - a.x) / 3
    path.bezierCurveTo(a.x + third, a[side] + entry / 3, b.x - third, b[side] - exit / 3, b.x, b[side])
  }
}

// The same gradient is stretched to the local band width at each screen column.
// This keeps the falloff continuous when the band bends or changes thickness.
const ribbonTextures = new Map<string, HTMLCanvasElement>()
function ribbonTexture(rising: boolean, trailBelow: boolean) {
  const key = String(rising) + '/' + trailBelow
  const cached = ribbonTextures.get(key)
  if (cached) return cached
  const strip = document.createElement('canvas')
  strip.width = 1
  strip.height = 256
  const ctx = strip.getContext('2d')!
  const gradient = ctx.createLinearGradient(0, trailBelow ? 256 : 0, 0, trailBelow ? 0 : 256)
  const rgb = rising ? '19,245,138' : '255,38,117'
  for (const [offset, alpha] of [[0,.62],[.09,.43],[.28,.22],[.62,.065],[1,0]]) {
    gradient.addColorStop(offset, 'rgba(' + rgb + ',' + alpha + ')')
  }
  ctx.fillStyle = gradient
  ctx.fillRect(0,0,1,256)
  ribbonTextures.set(key,strip)
  return strip
}

function paintRibbon(c: CanvasRenderingContext2D, points: RibbonPoint[], rising: boolean, smooth: boolean, finished: boolean, width: number) {
  if (!points.length) return
  const first = points[0], last = points[points.length - 1]
  if (last.x < -12 || first.x > width + 12) return
  const edge = new Path2D()
  edge.moveTo(first.x, first.trail)
  traceEdge(edge, points, 'trail', smooth)
  const reversed = [...points].reverse()
  const band = new Path2D(edge)
  band.lineTo(last.x,last.mid)
  traceEdge(band,reversed,'mid',smooth)
  band.closePath()
  c.save()
  c.clip(band)
  // Align strips to device pixels so adjacent columns have no hairline seams.
  const scale = c.getTransform().a
  const stride = Math.max(1, Math.round(scale))
  const shoulder = Math.min(18, (last.x - first.x) / 3)
  const above = ribbonTexture(rising,false), below = ribbonTexture(rising,true)
  for (let i=1; i<points.length; i++) {
    const a = points[i-1], b = points[i]
    if (b.x <= 0 || a.x >= width || b.x <= a.x) continue
    const trailAt = sampleSegment(points,i,'trail',smooth), midAt = sampleSegment(points,i,'mid',smooth)
    const left = Math.max(0, Math.round(a.x*scale)), right = Math.round(Math.min(width,b.x)*scale)
    for (let column=left; column<right; column+=stride) {
      const span = Math.min(stride,right-column)
      const x = (column + span/2) / scale
      const t = Math.max(0,Math.min(1,(x-a.x)/(b.x-a.x)))
      const trail = trailAt(t), mid = midAt(t)
      const height = Math.abs(trail-mid)
      if (height < .5) continue
      const fade = Math.min(1,(x-first.x)/shoulder,finished ? (last.x-x)/shoulder : 1)
      c.globalAlpha = Math.max(0,fade)
      c.drawImage(trail > mid ? below : above,column/scale,Math.min(trail,mid),span/scale,height)
    }
  }
  c.restore()

  c.save()
  c.lineJoin = 'round'
  c.lineCap = 'round'
  const color = rising ? up : down
  c.strokeStyle = color
  c.lineWidth = smooth ? 2.6 : 1.6
  if (smooth) {
    c.shadowColor = rising ? 'rgba(39,223,94,.65)' : 'rgba(255,69,65,.65)'
    c.shadowBlur = 6
  }
  c.stroke(edge)
  if (!finished) {
    c.fillStyle = color
    c.beginPath(); c.arc(last.x,last.trail,3.5,0,Math.PI*2); c.fill()
    c.shadowBlur = 0
    c.fillStyle = '#edfaff'
    c.beginPath(); c.arc(last.x,last.trail,1.5,0,Math.PI*2); c.fill()
  }
  c.restore()
}

export function marketOverlay(chart: IChartApi, series: ISeriesApi<'Candlestick'>) {
  let study: StudyBar[] = []
  let momentum: MomentumBar[] = []
  let liveLabel: { time: number; price: number; direction: LivePrediction['direction'] } | null = null
  let smooth = true
  let market: Market | undefined
  let repaint: (() => void) | undefined
  const x = (ms: number) => chart.timeScale().timeToCoordinate((ms / 1000) as UTCTimestamp)
  const y = (price: number) => series.priceToCoordinate(price)
  function drawMomentum(c: CanvasRenderingContext2D, width: number, height: number, step: number, foreground: boolean) {
    let band: RibbonPoint[] = []
    let direction = false
    let lastTime: number | undefined
    function fillMomentum() {
      if (band.length < 2 || band.at(-1)!.x < 0 || band[0].x > width) return
      const front = new Path2D()
      front.moveTo(band[0].x,band[0].trail)
      traceEdge(front,band,'trail',smooth)
      const area = new Path2D(front)
      const reverse = [...band].reverse()
      area.lineTo(reverse[0].x,reverse[0].mid)
      traceEdge(area,reverse,'mid',smooth)
      area.closePath()
      c.save()
      const rgb = direction ? '19,245,138' : '255,38,117'
      if (foreground) {
        const tint = c.createLinearGradient(0,Math.min(...band.map(p=>Math.min(p.trail,p.mid))),0,Math.max(...band.map(p=>Math.max(p.trail,p.mid)))+.1)
        tint.addColorStop(0,'rgba('+rgb+',.94)')
        tint.addColorStop(1,'rgba('+rgb+',.80)')
        c.fillStyle = tint
        c.shadowBlur = 8
        c.shadowColor = 'rgba('+rgb+',.48)'
        c.fill(area)
        c.shadowBlur = 0
        c.strokeStyle = direction ? '#57ffb0' : '#ff5b98'
        c.lineCap = 'round'
        c.lineWidth = 1.5
        c.stroke(front)
      } else {
        // Cast the color below rising runs and above falling runs. Each
        // vertical slice starts on the slow EMA so the fade follows the bend.
        const texture = ribbonTexture(direction,!direction)
        const depth = Math.min(105,height*.27)
        const scale = c.getTransform().a
        const stride = Math.max(1,Math.round(scale))
        for (let i=1; i<band.length; i++) {
          const left = band[i-1].x, right = band[i].x
          if (right <= left || right < 0 || left > width) continue
          const at = sampleSegment(band,i,'mid',smooth)
          const stop = Math.min(Math.round(right*scale),Math.ceil(width*scale))
          for (let col=Math.max(0,Math.round(left*scale)); col<stop; col+=stride) {
            const span = Math.min(stride,stop-col)
            const x = (col+span/2)/scale
            const y = at(Math.max(0,Math.min(1,(x-left)/(right-left))))
            const taper = Math.max(0,Math.min(1,(x-band[0].x)/12,(band[band.length-1].x-x)/12))
            c.globalAlpha = .54*taper
            c.drawImage(texture,col/scale,direction ? y : y-depth,span/scale,depth)
          }
        }
      }
      c.restore()
    }
    for (const bar of momentum) {
      const tx = x(bar.time), fast = y(bar.fast), slow = y(bar.slow)
      if (lastTime !== bar.time-step || tx === null || fast === null || slow === null) {
        fillMomentum()
        band = []
      }
      lastTime = bar.time
      if (tx === null || fast === null || slow === null) continue
      const point = {x:tx,trail:fast,mid:slow}
      const rising = bar.fast >= bar.slow
      const previousPoint = band.at(-1)
      if (previousPoint && rising !== direction) {
        const delta = previousPoint.trail - previousPoint.mid
        const t = delta / (delta - (fast-slow))
        const at = previousPoint.trail + t * (fast - previousPoint.trail)
        const cross = {x:previousPoint.x + t*(tx-previousPoint.x), trail:at, mid:at}
        if (t > 0) band.push(cross)
        fillMomentum()
        band = t < 1 ? [cross] : []
      }
      direction = rising
      band.push(point)
    }
    fillMomentum()
  }
  const background: IPrimitivePaneRenderer = {
    draw(target) {
      target.useMediaCoordinateSpace(({context: c, mediaSize: size}) => {
        c.save()
        const step = (market?.interval ?? 1) * 60_000
        drawMomentum(c,size.width,size.height,step,false)
        let run: RibbonPoint[] = []
        let previous: StudyBar | undefined
        let trail = 0, mid = 0
        for (const bar of study) {
          const continuous = previous && previous.rising === bar.rising && bar.time - previous.time === step
          if (!continuous) {
            if (previous) paintRibbon(c, run, previous.rising, smooth, true, size.width)
            run = []
          }
          // A five-bar EMA within each uninterrupted run removes the visual
          // staircase. Signal logic and marker prices use the confirmed bars.
          trail = smooth && continuous ? trail + (bar.trail - trail) / 3 : bar.trail
          mid = smooth && continuous ? mid + (bar.mid - mid) / 3 : bar.mid
          const tx = x(bar.time), ty = y(trail), my = y(mid)
          if (tx !== null && ty !== null && my !== null) run.push({x: tx, trail: ty, mid: my})
          else {
            paintRibbon(c, run, bar.rising, smooth, true, size.width)
            run = []
          }
          previous = bar
        }
        if (previous) paintRibbon(c, run, previous.rising, smooth, false, size.width)
        c.restore()
      })
    },
  }
  const labels: IPrimitivePaneRenderer = {
    draw(target) {
      target.useMediaCoordinateSpace(({context: c, mediaSize: size}) => {
        c.save()
        drawMomentum(c,size.width,size.height,(market?.interval ?? 1)*60_000,true)
        c.font = '700 10px system-ui, sans-serif'
        c.textAlign = 'center'
        c.textBaseline = 'middle'
        const liveBox = (() => {
          if (liveLabel) {
            const tx = x(liveLabel.time), ty = y(liveLabel.price)
            if (tx !== null && ty !== null && tx >= 0 && tx <= size.width && ty >= 0 && ty <= size.height) {
              const over = liveLabel.direction === 'Over', under = liveLabel.direction === 'Under'
              const text = liveLabel.direction === 'Wait' ? 'WAIT' : `BUY ${liveLabel.direction.toUpperCase()}`
              c.font = '700 12px system-ui, sans-serif'
              const w = c.measureText(text).width + 20, h = 25
              const left = Math.max(3, Math.min(size.width - w - 3, tx - w / 2))
              const preferred = under ? ty - h - 18 : ty + 18
              let top = Math.max(4, Math.min(size.height - h - 4, preferred))
              const targetY = market?.line == null ? null : y(market.line)
              if (targetY !== null && left + w > size.width - 100 && top < targetY + 14 && top + h > targetY - 14) {
                top = Math.max(4, Math.min(size.height - h - 4, under ? targetY - h - 18 : targetY + 18))
              }
              return {tx,ty,over,under,text,w,h,left,top}
            }
          }
          return null
        })()
        if (liveBox) {
          const {tx,ty,over,under,text,w,h,left,top} = liveBox
          c.font = '700 12px system-ui, sans-serif'
          const color = over ? '#13f58a' : under ? '#ff2675' : '#414959'
          c.fillStyle = color
          c.shadowColor = over ? 'rgba(19,245,138,.4)' : under ? 'rgba(255,38,117,.4)' : 'transparent'
          c.shadowBlur = 8
          c.beginPath(); c.roundRect(left, top, w, h, 7); c.fill()
          c.shadowBlur = 0
          const below = top > ty
          const edge = below ? top : top + h
          const pointer = Math.max(left + 9, Math.min(left + w - 9, tx))
          c.beginPath(); c.moveTo(pointer - 4, edge); c.lineTo(pointer + 4, edge)
          c.lineTo(pointer, edge + (below ? -6 : 6)); c.closePath(); c.fill()
          c.fillStyle = over ? '#06200b' : '#fff'
          c.fillText(text, left + w / 2, top + h / 2)
        }
        c.textAlign = 'left'
        c.font = font
        c.textBaseline = 'middle'
        // Allocate independent upper/lower lanes and prefer the latest turn
        // where two callouts overlap at the current zoom level.
        // A swing is known only after two later candles have closed.
        for (const b of study) {
          const level = b.structure
          if (!level) continue
          const left = x(level.from), right = x(b.time), at = y(level.price)
          if (left === null || right === null || at === null || right < 0 || left > size.width) continue
          c.strokeStyle = level.up ? '#387f46' : '#994740'; c.lineWidth = 1
          c.beginPath(); c.moveTo(left,at); c.lineTo(right,at); c.lineTo(right,at+(level.up?-4:4)); c.stroke()
          if (right-left > 62) {
            c.fillStyle = level.up ? '#89d591' : '#e69791'
            c.font = '9px system-ui'; c.fillText(level.up ? 'High broken' : 'Low broken',left+3,at+(level.up?-6:7))
          }
        }
        c.font = font
        const occupied = { above: Infinity, below: Infinity }
        for (let i = study.length-1; i >= 0; i--) {
          const b = study[i]
          if (!b.flip) continue
          const tx = x(b.time), ty = y(b.rising ? b.low : b.high)
          if (tx === null || ty === null || tx < 0 || tx > size.width || ty < 0 || ty > size.height) continue
          const lane = b.rising ? 'below' : 'above'
          const caption = (b.rising ? '▲ Trend up' : '▼ Trend down') + '  ' + fmt.format(b.close)
          const w = Math.ceil(c.measureText(caption).width) + 13, h = 19
          const left = Math.min(size.width - w - 2, Math.max(2, tx - w/2))
          if (left+w+4 > occupied[lane]) continue
          occupied[lane] = left
          const top = Math.max(20,Math.min(size.height-h-4, b.rising ? ty+14 : ty-14-h))
          const color = b.rising ? up : down
          c.strokeStyle = color; c.lineWidth = 1
          c.beginPath(); c.moveTo(tx, ty); c.lineTo(tx,b.rising ? top : top+h); c.stroke()
          const tail = ty + (b.rising ? 5 : -5)
          c.fillStyle = color
          c.beginPath(); c.moveTo(tx,ty); c.lineTo(tx-3.5,tail); c.lineTo(tx+3.5,tail); c.closePath(); c.fill()
          c.fillStyle = b.rising ? '#0f4824' : '#572422'
          c.beginPath(); c.roundRect(left+.5,top+.5,w,h,3); c.fill(); c.stroke()
          c.fillStyle = b.rising ? '#b8ffc4' : '#ffd7cf'
          c.fillText(caption,left+6,top+10)
        }
        c.restore()
      })
    },
  }
  const views = [{ zOrder: () => 'bottom' as const, renderer: () => background }, { zOrder: () => 'top' as const, renderer: () => labels }]
  series.attachPrimitive({ attached: ({requestUpdate}) => { repaint = requestUpdate }, paneViews: () => views })
  return {
    setStudy(rows: StudyBar[], smoothRibbon: boolean) { study = rows; smooth = smoothRibbon; repaint?.() },
    setMomentum(rows: MomentumBar[], smoothRibbon: boolean) { momentum = rows; smooth = smoothRibbon; repaint?.() },
    setLiveLabel(value: typeof liveLabel) { liveLabel = value; repaint?.() },
    setMarket(value: Market) { market = value; repaint?.() },
  }
}
