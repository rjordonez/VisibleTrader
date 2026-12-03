import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePriceTick, streamPrices } from '../src/app/btc/priceStream.ts'

const tick = {type:'ticker', product_id:'BTC-USD', price:'59300.12', time:'2026-12-03T04:00:00Z'}
test('validates streamed product, price and actual trade timestamp', () => {
  assert.deepEqual(parsePriceTick(tick), {symbol:'BTC',data:{price:59300.12,time:Date.parse(tick.time)}})
  for (const invalid of [null, {...tick,type:'heartbeat'}, {...tick,product_id:'BTC-EUR'}, {...tick,price:'NaN'}, {...tick,price:0}, {...tick,time:'invalid'}]) {
    assert.equal(parsePriceTick(invalid), null)
  }
})
test('streams immediately, rejects older ticks, reconnects and cleans up', context => {
  context.mock.timers.enable({apis:['setTimeout','setInterval']})
  const sockets: FakeSocket[] = []
  class FakeSocket {
    onopen: (() => void) | null = null
    onmessage: ((event: {data:string}) => void) | null = null
    onerror: (() => void) | null = null
    onclose: (() => void) | null = null
    sent = ''
    closed = false
    constructor() { sockets.push(this) }
    send(data: string) { this.sent = data }
    close() { this.closed = true; this.onclose?.() }
    emit(data: unknown) { this.onmessage?.({data:JSON.stringify(data)}) }
  }
  const original = globalThis.WebSocket
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
  const prices: number[] = []
  let failures = 0
  const stop = streamPrices((_symbol, data) => prices.push(data.price), () => failures++)
  try {
    sockets[0].onopen?.()
    assert.deepEqual(JSON.parse(sockets[0].sent).channels, ['ticker','heartbeat'])
    sockets[0].emit(tick)
    sockets[0].emit({...tick,price:'59301',time:'2026-12-03T04:00:00.100Z'})
    sockets[0].emit({...tick,price:'59000',time:'2026-12-03T03:59:59Z'})
    assert.deepEqual(prices,[59300.12,59301])
    sockets[0].close()
    assert.equal(failures,1)
    context.mock.timers.tick(1000)
    assert.equal(sockets.length,2)
    stop()
    assert.equal(sockets[1].closed,true)
    context.mock.timers.tick(60000)
    assert.equal(sockets.length,2)
  } finally { stop(); globalThis.WebSocket = original }
})
