import { WINDOW_MS, type Candle, type Point } from './marketData.ts'

export type LivePrediction = { direction: 'Over' | 'Under' | 'Wait'; over: number | null; reason: string }
const wait = (reason: string): LivePrediction => ({ direction: 'Wait', over: null, reason })

// Exchange and device clocks can differ slightly; the UI clock also ticks only
// once per second. Keep one freshness rule for the header, chart and signal.
export function isLiveSpot(spot: Point | null, now: number, start: number): spot is Point {
  return !!spot && Number.isFinite(spot.price) && spot.price > 0 && Number.isFinite(spot.time)
    && spot.time >= start && spot.time < start + WINDOW_MS
    && spot.time <= now + 5000 && now - spot.time <= 15_000
}

// Experimental zero-drift log-price diffusion, not a calibrated settlement model.
// One-minute squared log returns estimate variance per minute; remaining-time
// variance scales linearly with time (Brownian scaling). Coinbase is a proxy
// for venue settlement prices, so these estimates must not be called accuracy.
function normalCdf(z: number) {
  const t = 1 / (1 + .2316419 * Math.abs(z))
  const tail = .3989422804014327 * Math.exp(-z * z / 2) * t *
    (.319381530 + t * (-.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return z >= 0 ? 1 - tail : tail
}

export function predictLive({ now, start, spot, target, candles, failed = false }: {
  now: number; start: number; spot: Point | null; target: number | null
  candles?: { bars: Candle[]; asOf: number }; failed?: boolean
}): LivePrediction {
  const end = start + WINDOW_MS
  if (now >= end || now < start) return wait('Round ended')
  if (failed) return wait('Data delayed')
  if (target === null || !Number.isFinite(target) || target <= 0) return wait('Awaiting target')
  if (!isLiveSpot(spot, now, start)) return wait('Price delayed')
  if (!candles || now - candles.asOf > 90_000 || candles.asOf > now + 2000) return wait('Loading volatility')
  const closed = candles.bars.filter(b => b.time + 60_000 <= Math.min(now, candles.asOf)).slice(-31)
  if (closed.length < 31 || now - (closed.at(-1)!.time + 60_000) > 90_000) return wait('Loading volatility')
  let variance = 0
  for (let i = 1; i < closed.length; i++) {
    if (closed[i].time - closed[i-1].time !== 60_000 || !Number.isFinite(closed[i].close) || closed[i].close <= 0 || !Number.isFinite(closed[i-1].close) || closed[i-1].close <= 0) return wait('Incomplete price history')
    variance += Math.log(closed[i].close / closed[i-1].close) ** 2 / 30
  }
  if (variance <= 0 || !Number.isFinite(variance)) return wait('Insufficient volatility')
  // Include quote age in the uncertainty instead of treating an old quote as current.
  const deviation = Math.sqrt(variance * (end - Math.min(now, spot.time)) / 60_000)
  const over = normalCdf(Math.log(spot.price / target) / deviation)
  return { direction: over >= .55 ? 'Over' : over <= .45 ? 'Under' : 'Wait', over, reason: 'Coinbase-based estimate' }
}
