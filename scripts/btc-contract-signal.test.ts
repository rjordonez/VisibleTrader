import assert from 'node:assert/strict'
import test from 'node:test'
import { WINDOW_MS, type Candle } from '../src/app/btc/marketData.ts'
import { recordContractReadings, type ContractReading } from '../src/app/btc/momentum.ts'

const start = Date.UTC(2026, 11, 2, 2, 45)
function history(change: number): Candle[] {
  return Array.from({ length: 25 }, (_, index) => {
    const close = 60_000 + index * change
    return { time: start + (index - 24) * WINDOW_MS, open: close, close, high: close + 1, low: close - 1, volume: 1 }
  })
}

test('each quarter gets a reading, including consecutive identical calls and Wait', () => {
  for (const [change, signal] of [[30, 'Buy'], [-30, 'Sell'], [0, 'Wait']] as const) {
    const bars = history(change)
    const readings = recordContractReadings(new Map(), bars, start + 120_000, start)
    // Thirteen closed candles warm up the slower average. The final candle is still open.
    assert.equal(readings.length, 12)
    readings.forEach((r, i) => {
      assert.deepEqual(r, { start: bars[13 + i].time, price: bars[12 + i].close, signal })
    })
  }
})

test('the open candle cannot influence a call until the following quarter', () => {
  const bars = history(30)
  const open = bars.at(-1)!
  open.low = open.close = 50_000
  const saved = new Map<number, ContractReading>()
  const current = recordContractReadings(saved, bars, start, start).at(-1)!
  assert.equal(current.signal, 'Buy')
  const next = recordContractReadings(saved, bars, start + WINDOW_MS, start + WINDOW_MS).at(-1)!
  assert.deepEqual(next, { start: start + WINDOW_MS, price: 50_000, signal: 'Sell' })
  recordContractReadings(saved, history(-30), start + WINDOW_MS, start + WINDOW_MS)
  assert.deepEqual(saved.get(start), current)
  assert.deepEqual(saved.get(next.start), next)
})

test('a stale snapshot or missing quarter cannot supply the current signal', () => {
  const saved = new Map<number, ContractReading>()
  const bars = history(30)
  recordContractReadings(saved, bars, start - 1, start)
  assert.equal(saved.has(start), false)
  recordContractReadings(saved, bars.filter(bar => bar.time !== start - WINDOW_MS), start, start)
  assert.equal(saved.has(start), false)
  recordContractReadings(saved, bars, start, start)
  assert.equal(saved.get(start)?.signal, 'Buy')
})
