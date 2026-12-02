import type { Candle } from './marketData'

type Signal = 'Buy' | 'Sell' | 'Wait'
export type MomentumBar = Candle & {
  fast: number; slow: number; signal: Signal; changed: boolean
}

export function calculateMomentum(bars: Candle[], asOf: number, interval: number): MomentumBar[] {
  const result: MomentumBar[] = []
  const step = interval * 60_000
  let previous: Candle | undefined
  let lastSignal: Signal | undefined
  let count = 0, fast = 0, slow = 0, atr = 0
  for (const bar of bars) {
    if (bar.time + step > asOf) break
    if (!previous || bar.time - previous.time !== step) {
      count = fast = slow = atr = 0
      previous = lastSignal = undefined
    }
    count++
    // Seed each EMA with its own simple average before applying the EMA weight.
    fast = count <= 5 ? fast + bar.close / 5 : fast + (bar.close - fast) / 3
    slow = count <= 13 ? slow + bar.close / 13 : slow + (bar.close - slow) / 7
    const prior = previous?.close ?? bar.close
    const range = Math.max(bar.high,prior) - Math.min(bar.low,prior)
    atr = count <= 10 ? atr + range / 10 : atr + (range - atr) / 10
    if (count >= 13) {
      const spread = fast - slow
      const signal: Signal = Math.abs(spread) <= .1 * atr ? 'Wait' : spread > 0 ? 'Buy' : 'Sell'
      result.push({...bar, fast, slow, signal, changed: signal !== 'Wait' && lastSignal !== undefined && lastSignal !== signal})
      if (signal !== 'Wait' || lastSignal === undefined) lastSignal = signal
    }
    previous = bar
  }
  return result
}
