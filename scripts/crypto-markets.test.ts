import test from 'node:test'
import assert from 'node:assert/strict'
import {getSpot,getCandles,getKalshi,getPolyMarket} from '../src/app/btc/marketData.ts'
import {coins} from '../src/app/btc/coins.ts'
import {priceUsd} from '../src/app/btc/format.ts'

test('every supported coin requests its own spot, candles and exchange contracts', async () => {
 const original = globalThis.fetch
 const urls: URL[] = []
 const start = 1_796_268_600_000
 globalThis.fetch = async input => {
  const url = new URL(String(input),'http://local');urls.push(url)
  const symbol = url.searchParams.get('symbol')
  const data = url.pathname === '/api/polymarket/events' ? [{slug:url.searchParams.get('slug'),eventMetadata:{priceToBeat:1},markets:[{closed:false,conditionId:'condition',outcomes:'["Up","Down"]',clobTokenIds:'["up","down"]'}]}]
   : url.pathname === '/api/kalshi' ? {markets:[{ticker:`KX${symbol}15M-test`,open_time:new Date(start).toISOString(),close_time:new Date(start+900000).toISOString(),floor_strike:1}]}
   : url.searchParams.get('view') === 'candles' ? [] : {price:'1',time:new Date().toISOString()}
  return new Response(JSON.stringify(data),{status:200})
 }
 try {
  for (const coin of coins) {
   const signal = new AbortController().signal
   await getSpot(signal,coin.symbol)
   await getCandles(start,1,signal,coin.symbol)
   const kalshi = await getKalshi(start,signal,coin.symbol)
   await getPolyMarket(start,signal,coin.symbol)
   assert.ok(kalshi.ticker.startsWith(`KX${coin.symbol}15M-`))
   const requests = urls.splice(0)
   assert.equal(requests[0].searchParams.get('symbol'),coin.symbol)
   assert.equal(requests[1].searchParams.get('symbol'),coin.symbol)
   assert.equal(requests[3].searchParams.get('slug'),`${coin.symbol.toLowerCase()}-updown-15m-${start/1000}`)
  }
 } finally {globalThis.fetch=original}
})
test('small coin targets and differences keep meaningful decimal precision',()=>{
 assert.equal(priceUsd(.057858,6),'$0.057858')
 assert.equal(priceUsd(.000021,6),'$0.000021')
 assert.equal(priceUsd(.92691,5),'$0.92691')
})
test('missing or expired Kalshi contracts do not supply a target for this round', async () => {
 const original = globalThis.fetch
 const start = 1796268600000
 try {
  for (const markets of [[], [{ticker:'KXBTC15M-old',open_time:new Date(start-900000).toISOString(),close_time:new Date(start).toISOString(),floor_strike:59000}]]) {
   globalThis.fetch = async () => new Response(JSON.stringify({markets}),{status:200})
   assert.equal(await getKalshi(start,new AbortController().signal,'BTC'),null)
  }
 } finally {globalThis.fetch=original}
})
