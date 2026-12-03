import test from 'node:test'
import assert from 'node:assert/strict'
import { aggregateCandles } from '../src/app/btc/marketData.ts'
const rows = [0,1,2].map(n => ({time:n*60000,open:10+n,high:15+n,low:8+n,close:12+n,volume:2}))
test('3m candles preserve OHLC and total volume', () => {
 assert.deepEqual(aggregateCandles(rows,3,1,180000), [{time:0,open:10,high:17,low:8,close:14,volume:6}])
})
test('incomplete closed buckets are omitted, current buckets remain live', () => {
 assert.equal(aggregateCandles(rows.slice(0,2),3,1,180000).length,0)
 assert.equal(aggregateCandles(rows.slice(0,2),3,1,120000).length,1)
})
test('30m aggregates two quarter-hour candles', () => {
 assert.equal(aggregateCandles([rows[0],{...rows[1],time:900000}],30,15,1800000)[0].volume,4)
})
