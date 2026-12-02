import { WINDOW_MS, type Candle } from './marketData.ts'

type Signal = 'Buy' | 'Sell' | 'Wait'
export type MomentumBar = Candle & {
  fast: number; slow: number; signal: Signal
}
export type ContractReading = { start: number; price: number; signal: Signal }

export function calculateMomentum(bars: Candle[], asOf: number, interval: number): MomentumBar[] {
  const result: MomentumBar[] = []
  const step = interval * 60_000
  let previous: Candle | undefined
  let count = 0, fast = 0, slow = 0, atr = 0
  for (const bar of bars) {
    if (bar.time + step > asOf) break
    if (!previous || bar.time - previous.time !== step) {
      count = fast = slow = atr = 0
      previous = undefined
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
      result.push({...bar, fast, slow, signal})
    }
    previous = bar
  }
  return result
}

// A candle's closing price first becomes available at the following contract's open.
export function recordContractReadings(history: Map<number, ContractReading>, bars: Candle[], asOf: number, start: number) {
  const cutoff = Math.min(asOf, start)
  for (const bar of calculateMomentum(bars, cutoff, 15)) {
    const open = bar.time + WINDOW_MS
    if (open % WINDOW_MS === 0 && !history.has(open)) {
      history.set(open, { start: open, price: bar.close, signal: bar.signal })
    }
  }
  const first = bars[0]?.time
  if (first !== undefined) {
    for (const open of history.keys()) {
      if (open < first) history.delete(open)
    }
  }
  return [...history.values()].filter(reading => reading.start <= start).sort((a, b) => a.start - b.start)
}
