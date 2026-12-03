import test from 'node:test'
import assert from 'node:assert/strict'
import { parseTrades, mergeFlow, measureFlow, appendFlow, oldestFlowTrade } from '../src/app/btc/orderFlow.ts'

test('maker sell is buyer initiated and duplicate batches do not inflate volume', () => {
  const rows = parseTrades([{time:new Date(600000).toISOString(), trade_id:1, size:'2', side:'sell'}, {time:new Date(600000).toISOString(), trade_id:2, size:'1', side:'buy'}])
  assert.equal(rows[0].buying, true)
  const history = mergeFlow(mergeFlow(undefined, rows, 600000), rows, 604000)
  assert.equal(history.trades.length, 2)
  assert.equal(Math.round(measureFlow(history, 604000, false).buyers!), 67)
})
test('speed uses the preceding five minutes, excluding current minute', () => {
  const history = {since:0, received:360000, trades:[{id:1,time:120000,size:10,buying:true}, {id:2,time:330000,size:4,buying:true}]}
  assert.equal(measureFlow(history,360000,false).buySpeed,2)
  assert.equal(measureFlow(history,360000,false).sellSpeed,null)
  assert.equal(measureFlow(history,381000,false).buyers,null)
  assert.equal(measureFlow(history,360000,true).buyers,null)
})
test('missing overlap resets warmup', () => {
  const history = {since:0,received:360000,trades:[{id:1,time:359000,size:1,buying:true}]}
  const next = mergeFlow(history,[{id:9,time:363000,size:1,buying:false}],364000)
  assert.equal(next.since,363000)
  assert.equal(measureFlow(next,364000,false).ready,false)
})

test('stream updates immediately and late backfills preserve live trades without double counting', () => {
  const live = {id:2,time:360000,size:4,buying:true}
  let history = appendFlow(undefined,[live],360000)
  history = appendFlow(history,[{id:1,time:120000,size:10,buying:true}, live],360001,0)
  assert.equal(history.trades.length,2)
  assert.equal(measureFlow(history,360001,false).buySpeed,2)
  history = appendFlow(history,[{id:3,time:360002,size:4,buying:false}],360002)
  assert.equal(measureFlow(history,360002,false).buyers,50)
  assert.equal(measureFlow(history,360002,true).buyers,null)
})
test('heartbeats keep quiet markets connected while the rolling minute expires', () => {
  const history = appendFlow({since:0,received:360000,trades:[{id:1,time:359000,size:1,buying:true}]},[],420000)
  assert.equal(measureFlow(history,420000,false).live,true)
  assert.equal(measureFlow(history,420000,false).buyers,null)
})

test('busy-market backfill retains completed pages across multiple request budgets', () => {
  const now = 600000
  let history = appendFlow(undefined,[{id:30000,time:now,size:2,buying:true}],now)
  let cursor: number | undefined
  for (let pass=0;pass<3;pass++) {
    for (let page=0;page<12;page++) {
      const index=pass*12+page+1
      const batch=[{id:30000-index,time:now-index*10000,size:1,buying:index%2===0}]
      const oldest=oldestFlowTrade(batch)!
      if (cursor !== undefined) assert.ok(oldest.id<cursor)
      cursor=oldest.id
      history=appendFlow(history,batch,now,oldest.time)
    }
    assert.equal(measureFlow(history,now,false).ready,pass===2)
  }
  assert.equal(history.trades.length,37)
  assert.notEqual(measureFlow(history,now,false).buySpeed,null)
  assert.notEqual(measureFlow(history,now,false).sellSpeed,null)
})
test('pagination cursor uses the oldest trade ID even when timestamp ordering differs', () => {
  assert.equal(oldestFlowTrade([{id:12,time:10,size:1,buying:true},{id:10,time:11,size:1,buying:true}])?.id,10)
})
