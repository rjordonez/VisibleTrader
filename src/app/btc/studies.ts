import type { Candle } from './marketData'

export type StudyBar = {
  time: number; high: number; low: number; close: number; mid: number; trail: number; rising: boolean; flip: boolean
  structure?: { price: number; from: number; up: boolean }; atr: number; rsi: number | null; relativeVolume: number | null
}

// Use Wilder's initial simple average and subsequent exponential smoothing.
// Restart after missing minutes so a feed gap cannot produce a crossover.
export function calculateStudies(candles: Candle[], asOf: number, interval = 1): StudyBar[] {
  const result: StudyBar[] = []
  let pivotHigh: Candle | undefined, pivotLow: Candle | undefined
  const swing: Candle[] = []
  const step = interval * 60_000
  let previous: Candle | undefined
  let count = 0, atr = 0, gain = 0, loss = 0, upper = 0, lower = 0
  let rising = false
  const volumes: number[] = []
  for (const bar of candles) {
    if (bar.time + step > asOf) break
    if (!previous || previous.time + step !== bar.time) {
      previous = pivotHigh = pivotLow = undefined
      swing.length = 0
      count = atr = gain = loss = upper = lower = 0
      rising = false
      volumes.length = 0
    }
    swing.push(bar)
    if (swing.length > 5) swing.shift()
    if (swing.length === 5) {
      const middle = swing[2]
      const others = [swing[0], swing[1], swing[3], swing[4]]
      if (others.every(b => middle.high > b.high)) pivotHigh = middle
      if (others.every(b => middle.low < b.low)) pivotLow = middle
    }
    let structure: StudyBar['structure']
    if (pivotHigh && bar.close > pivotHigh.high) {
      structure = { price: pivotHigh.high, from: pivotHigh.time, up: true }
      pivotHigh = undefined
    } else if (pivotLow && bar.close < pivotLow.low) {
      structure = { price: pivotLow.low, from: pivotLow.time, up: false }
      pivotLow = undefined
    }
    count++
    const prevClose = previous?.close ?? bar.close
    const range = Math.max(bar.high - bar.low, Math.abs(bar.high - prevClose), Math.abs(bar.low - prevClose))
    atr = count <= 10 ? atr + range / 10 : (9 * atr + range) / 10
    const change = bar.close - prevClose
    const up = Math.max(0, change), down = Math.max(0, -change)
    if (count <= 15) {
      gain += up / 14
      loss += down / 14
    } else {
      gain = (13 * gain + up) / 14
      loss = (13 * loss + down) / 14
    }
    const mid = (bar.high + bar.low) / 2
    if (count >= 10) {
      const top = mid + 3 * atr, bottom = mid - 3 * atr
      upper = count === 10 || top < upper || prevClose > upper ? top : upper
      lower = count === 10 || bottom > lower || prevClose < lower ? bottom : lower
      const wasRising = rising
      if (count > 10) rising = rising ? bar.close >= lower : bar.close > upper
      const volumeSum = volumes.reduce((sum,v) => sum + v, 0)
      result.push({ time: bar.time, high: bar.high, low: bar.low, close: bar.close, structure, mid, atr, rising, trail: rising ? lower : upper,
        flip: count > 10 && rising !== wasRising,
        rsi: count < 15 ? null : gain + loss === 0 ? 50 : 100 * gain / (gain + loss),
        relativeVolume: volumes.length === 20 && volumeSum > 0 ? 20 * bar.volume / volumeSum : null })
    }
    volumes.push(bar.volume)
    if (volumes.length > 20) volumes.shift()
    previous = bar
  }
  return result
}
