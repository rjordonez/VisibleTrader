import { coins, type CoinSymbol } from './coins.ts'
import type { Point } from './marketData'

export function parsePriceTick(value: unknown): {symbol: CoinSymbol; data: Point} | null {
  if (!value || typeof value !== 'object') return null
  const tick = value as Record<string, unknown>
  if (tick.type !== 'ticker') return null
  const coin = coins.find(coin => `${coin.symbol}-USD` === tick.product_id)
  const price = typeof tick.price === 'string' || typeof tick.price === 'number' ? Number(tick.price) : NaN
  const time = typeof tick.time === 'string' ? Date.parse(tick.time) : NaN
  if (!coin || !Number.isFinite(price) || price <= 0 || !Number.isFinite(time)) return null
  return {symbol:coin.symbol, data:{price, time}}
}

// One public connection for all assets; no batching timer between a tick and React.
export function streamPrices(publish: (symbol: CoinSymbol, data: Point) => void, disconnected: () => void) {
  let stopped = false
  let socket: WebSocket | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let receivedAt = Date.now()
  const latest = new Map<CoinSymbol, number>()
  const connect = () => {
    if (stopped) return
    receivedAt = Date.now()
    const current = new WebSocket('wss://ws-feed.exchange.coinbase.com')
    socket = current
    current.onopen = () => current.send(JSON.stringify({
      type:'subscribe', product_ids:coins.map(coin => `${coin.symbol}-USD`), channels:['ticker', 'heartbeat'],
    }))
    current.onmessage = event => {
      if (stopped || socket !== current) return
      let message: unknown
      try { message = JSON.parse(event.data) } catch { return }
      receivedAt = Date.now()
      if (message && typeof message === 'object' && 'type' in message && message.type === 'error') {
        current.close()
        return
      }
      const tick = parsePriceTick(message)
      if (!tick) return
      attempt = 0
      if (tick.data.time < (latest.get(tick.symbol) ?? 0)) return
      latest.set(tick.symbol, tick.data.time)
      publish(tick.symbol, tick.data)
    }
    current.onerror = () => current.close()
    current.onclose = () => {
      if (stopped || socket !== current) return
      disconnected()
      retry = setTimeout(connect, Math.min(30000, 1000 * 2 ** attempt++))
    }
  }
  const watchdog = setInterval(() => {
    if (socket && Date.now() - receivedAt > 15000) socket.close()
  }, 5000)
  connect()
  return () => {
    stopped = true
    clearTimeout(retry)
    clearInterval(watchdog)
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
      socket.close()
    }
  }
}
