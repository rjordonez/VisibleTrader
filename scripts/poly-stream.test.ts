import test from 'node:test'
import assert from 'node:assert/strict'
import { updatePolyBook, polyStreamFill } from '../src/app/btc/polyStream.ts'

test('snapshot and absolute depth changes preserve ordering and remove zero levels',()=>{
  const book = updatePolyBook(undefined,{event_type:'book',asset_id:'up',timestamp:'100',bids:[{price:'0.4',size:'10'}],asks:[{price:'0.6',size:'20'}]},'up')!
  const changed = updatePolyBook(book,{event_type:'price_change',timestamp:'101',price_changes:[{asset_id:'up',side:'BUY',price:'0.4',size:'3'},{asset_id:'up',side:'SELL',price:'0.6',size:'0'},{asset_id:'down',side:'BUY',price:'0.2',size:'99'}]},'up')!
  assert.equal(changed.bids[0].size,3)
  assert.equal(changed.asks.length,0)
  assert.equal(changed.bids.length,1)
  assert.equal(updatePolyBook(changed,{event_type:'book',asset_id:'up',timestamp:'99',bids:[],asks:[]},'up'),changed)
  assert.equal(updatePolyBook(undefined,{event_type:'price_change',timestamp:'101',price_changes:[]},'up'),undefined)
})
test('live trades preserve buy/sell and over/under independently',()=>{
  for (const side of ['BUY','SELL']) for (const token of ['up','down']) {
    const fill = polyStreamFill({event_type:'last_trade_price',asset_id:token,side,price:'0.3',size:'10',timestamp:'1000',transaction_hash:'hash'},'up','down')!
    assert.equal(fill.action,side === 'BUY'?'Buy':'Sell')
    assert.equal(fill.outcome,token === 'up'?'Up':'Down')
    assert.equal(fill.value,3)
  }
  assert.equal(polyStreamFill({event_type:'last_trade_price',asset_id:'other'},'up','down'),null)
})
