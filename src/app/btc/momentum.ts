import type { Candle } from './marketData'

type Signal = 'Buy' | 'Sell' | 'Wait'
export type MomentumBar = Candle & {
  fast: number; slow: number; signal: Signal; changed: boolean
  atr: number; rsi: number | null; relativeVolume: number | null
}

export function calculateMomentum(bars: Candle[], asOf: number, interval: number): MomentumBar[] {
  const result: MomentumBar[] = []
  const step = interval * 60_000
  let previous: Candle | undefined
  let lastSignal: Signal | undefined
  let count = 0, fast = 0, slow = 0, atr = 0, gain = 0, loss = 0
  const volumes: number[] = []
  for (const bar of bars) {
    if (bar.time + step > asOf) break
    if (!previous || bar.time - previous.time !== step) {
      count = fast = slow = atr = gain = loss = 0
      previous = lastSignal = undefined
      volumes.length = 0
    }
    count++
    // Seed each EMA with its own simple average before applying the EMA weight.
    fast = count <= 5 ? fast + bar.close / 5 : fast + (bar.close - fast) / 3
    slow = count <= 13 ? slow + bar.close / 13 : slow + (bar.close - slow) / 7
    const prior = previous?.close ?? bar.close
    const range = Math.max(bar.high,prior) - Math.min(bar.low,prior)
    atr = count <= 10 ? atr + range / 10 : atr + (range - atr) / 10
    const up = Math.max(0,bar.close-prior), down = Math.max(0,prior-bar.close)
    gain = count <= 15 ? gain + up / 14 : (13*gain + up) / 14
    loss = count <= 15 ? loss + down / 14 : (13*loss + down) / 14
    if (count >= 13) {
      const spread = fast - slow
      const signal: Signal = Math.abs(spread) <= .1 * atr ? 'Wait' : spread > 0 ? 'Buy' : 'Sell'
      const volumeSum = volumes.reduce((sum,v) => sum+v,0)
      result.push({...bar, fast, slow, signal, changed: signal !== 'Wait' && lastSignal !== undefined && lastSignal !== signal,
        atr, rsi: count < 15 ? null : gain + loss === 0 ? 50 : 100 * gain / (gain+loss),
        relativeVolume: volumes.length === 20 && volumeSum > 0 ? bar.volume * 20 / volumeSum : null})
      if (signal !== 'Wait' || lastSignal === undefined) lastSignal = signal
    }
    volumes.push(bar.volume)
    if (volumes.length > 20) volumes.shift()
    previous = bar
  }
  return result
}
