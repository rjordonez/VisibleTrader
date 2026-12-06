import assert from 'node:assert/strict'
import test from 'node:test'
import { isLiveSpot, predictLive } from '../src/app/btc/livePrediction.ts'
import { WINDOW_MS } from '../src/app/btc/marketData.ts'
const start = 1800000000000
function input(left = 24000, price = 59304.02, target = 59318.48) {
 const now = start + WINDOW_MS - left
 const lastClosed = Math.floor(now/60000)*60000-60000
 const bars = Array.from({length:31},(_,i)=>({time:lastClosed-(30-i)*60000, open:59300, close:59300+(i%2)*8, high:59310, low:59290, volume:1}))
 return {start,now,spot:{price,time:now},target,candles:{bars,asOf:now}}
}
test('screenshot price and time with synthetic volatility favor Under',()=>{
 assert.equal(predictLive(input()).direction,'Under')
})
test('live price crossing target changes direction without a new round',()=>{
 assert.equal(predictLive(input(24000,59304)).direction,'Under')
 assert.equal(predictLive(input(24000,59340)).direction,'Over')
})
test('less time strengthens the estimate at a fixed gap',()=>{
 assert.ok(predictLive(input(24000)).over! < predictLive(input(600000)).over!)
})
test('venue target changes recalculate the estimate',()=>{
 assert.equal(predictLive(input(24000,59304,59280)).direction,'Over')
 assert.equal(predictLive(input(24000,59304,59320)).direction,'Under')
})
test('at target is a close call; greater volatility lowers conviction',()=>{
 assert.equal(predictLive(input(24000,59318.48)).direction,'Wait')
 const high = input(); high.candles.bars.forEach((b,i)=>b.close=59300+(i%2)*80)
 assert.ok(predictLive(high).over! > predictLive(input()).over!)
})
test('expired rounds, stale prices, missing targets and failed feeds never keep a direction',()=>{
 const base=input()
 for(const value of [{...base,now:start+WINDOW_MS},{...base,spot:{...base.spot,time:base.now-16000}},{...base,target:null},{...base,failed:true},{...base,candles:{...base.candles,asOf:base.now-100000}}]) {
  assert.equal(predictLive(value).over,null)
  assert.equal(predictLive(value).direction,'Wait')
 }
})
test('insufficient, gapped and flat histories do not invent certainty',()=>{
 for(const bars of [input().candles.bars.slice(1),input().candles.bars.map((b,i)=>({...b,time:b.time+(i===5?1000:0)})),input().candles.bars.map(b=>({...b,close:59300}))]) {
  assert.equal(predictLive({...input(),candles:{...input().candles,bars}}).over,null)
 }
})
test('open candles do not leak into volatility',()=>{
 const base=input()
 const result=predictLive(base)
 base.candles.bars.push({...base.candles.bars.at(-1)!,time:Math.floor(base.now/60000)*60000,close:100})
 assert.deepEqual(predictLive(base),result)
})

test('exchange clock skew and UI clock ticks do not alternate Under and Wait',()=>{
 const base = input()
 for (const ahead of [1980, 2980, 2480, 1980, 5000]) {
  const spot = {...base.spot, time: base.now + ahead}
  assert.equal(isLiveSpot(spot, base.now, base.start), true)
  assert.equal(predictLive({...base, spot}).direction, 'Under')
 }
})

test('clock skew tolerance still rejects stale, implausibly future and wrong-round prices',()=>{
 const base = input()
 for (const time of [base.now - 15001, base.now + 5001, start - 1, start + WINDOW_MS]) {
  const spot = {...base.spot, time}
  assert.equal(isLiveSpot(spot, base.now, start), false)
  assert.equal(predictLive({...base, spot}).direction, 'Wait')
 }
})
