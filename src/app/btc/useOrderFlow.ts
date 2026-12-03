import type { CoinSymbol } from './coins'
import { useEffect, useState } from 'react'
import { parseTrades, measureFlow, appendFlow, oldestFlowTrade, type FlowHistory } from './orderFlow'

async function getTrades(signal: AbortSignal, symbol: CoinSymbol, after?: number) {
  const response = await fetch('/api/crypto-spot?view=trades&symbol=' + symbol + '&limit=1000' + (after === undefined ? '' : `&after=${after}`), {
    cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]),
  })
  if (!response.ok) throw new Error('Trades unavailable')
  return parseTrades(await response.json())
}

export function useOrderFlow(now: number, symbol: CoinSymbol = 'BTC') {
  const [feed, setFeed] = useState<{symbol: CoinSymbol; history?: FlowHistory; failed: boolean}>({symbol, failed:true})
  useEffect(() => {
    let stopped = false
    let socket: WebSocket
    let retry: ReturnType<typeof setTimeout>
    let history: FlowHistory | undefined
    let healthy = false
    let lastMessage = Date.now()
    let attempt = 0
    let loading = false
    let lastTradeId = 0
    let backfillCursor: number | undefined
    let generation = 0
    let continuation: ReturnType<typeof setTimeout>
    let lastReconcile = 0
    const controller = new AbortController()
    const publish = () => { if (!stopped) setFeed({symbol, history, failed:!healthy}) }
    // REST seeds the six-minute baseline and reconciles any dropped matches.
    // Live volume is updated by individual matches, never by batched ticker sizes.
    const reconcile = async () => {
      if (loading || stopped) return
      clearTimeout(continuation)
      loading = true
      lastReconcile = Date.now()
      const session = generation
      const current = () => !stopped && session === generation
      try {
        const batch = await getTrades(controller.signal, symbol)
        if (!current()) return
        for (const trade of batch) lastTradeId = Math.max(lastTradeId, trade.id)
        // Publish each page as it arrives; never throw away successful history
        // when a later request fails or the per-pass request budget is reached.
        const first = oldestFlowTrade(batch)
        history = appendFlow(history, batch, Date.now(), first?.time)
        if (backfillCursor === undefined) backfillCursor = first?.id
        publish()
        for (let page = 0; page < 12 && backfillCursor !== undefined && history.since > Date.now() - 360_000; page++) {
          const older = await getTrades(controller.signal, symbol, backfillCursor)
          if (!current()) return
          const oldest = oldestFlowTrade(older)
          if (!oldest || oldest.id >= backfillCursor) break
          backfillCursor = oldest.id
          history = appendFlow(history, older, Date.now(), oldest.time)
          publish()
        }
      } catch { /* Retry from the saved cursor, retaining completed pages. */ }
      finally {
        loading = false
        if (!stopped && (!history || history.since > Date.now() - 360_000)) {
          continuation = setTimeout(() => { void reconcile() }, 1500)
        }
      }
    }
    const connect = () => {
      if (stopped) return
      lastMessage = Date.now()
      const current = new WebSocket('wss://ws-feed.exchange.coinbase.com')
      socket = current
      current.onopen = () => {
        current.send(JSON.stringify({type:'subscribe', product_ids:[`${symbol}-USD`], channels:['matches','heartbeat']}))
        void reconcile()
      }
      current.onmessage = event => {
        if (stopped || socket !== current) return
        let message
        try { message = JSON.parse(event.data) } catch { return }
        if (message.type === 'error') { current.close(); return }
        if (message.product_id !== `${symbol}-USD`) return
        lastMessage = Date.now()
        if (!['match','last_match','heartbeat'].includes(message.type)) return
        healthy = true
        attempt = 0
        if (message.type === 'heartbeat' && Number(message.last_trade_id) > lastTradeId && Date.now() - lastReconcile > 5000) void reconcile()
        if (Number.isSafeInteger(message.trade_id)) lastTradeId = Math.max(lastTradeId, message.trade_id)
        const batch = message.type === 'heartbeat' ? [] : parseTrades([message])
        history = appendFlow(history, batch, Date.now())
        publish()
      }
      current.onerror = () => current.close()
      current.onclose = () => {
        if (stopped || socket !== current) return
        healthy = false
        generation++
        backfillCursor = undefined
        lastTradeId = 0
        clearTimeout(continuation)
        history = undefined // Rebuild after a gap rather than treating missing volume as zero.
        publish()
        retry = setTimeout(connect, Math.min(30000, 1000 * 2 ** attempt++))
      }
    }
    connect()
    const recovery = setInterval(() => { void reconcile() }, 30000)
    const watchdog = setInterval(() => { if (Date.now() - lastMessage > 15000) socket.close() }, 5000)
    return () => {
      stopped = true
      controller.abort()
      clearTimeout(retry)
      clearTimeout(continuation)
      clearInterval(recovery)
      clearInterval(watchdog)
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
      socket.close()
    }
  }, [symbol])
  return measureFlow(feed.symbol === symbol ? feed.history : undefined, Math.max(now, feed.history?.received ?? now), feed.failed)
}
