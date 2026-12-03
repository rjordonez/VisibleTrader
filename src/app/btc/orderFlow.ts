export type FlowTrade = { id: number; time: number; size: number; buying: boolean }
export type FlowHistory = { trades: FlowTrade[]; since: number; received: number }
const MINUTE = 60_000

export function parseTrades(rows: unknown): FlowTrade[] {
  if (!Array.isArray(rows)) throw new Error('Invalid trades')
  return rows.flatMap(row => {
    const time = Date.parse(row.time), size = Number(row.size), id = Number(row.trade_id)
    return Number.isFinite(time) && Number.isSafeInteger(id) && size > 0 && Number.isFinite(size) && ['buy', 'sell'].includes(row.side)
      // Coinbase reports the maker side: a resting sell is an aggressive buy.
      ? [{ id, time, size, buying: row.side === 'sell' }] : []
  }).sort((a, b) => a.time - b.time || a.id - b.id)
}

export function mergeFlow(previous: FlowHistory | undefined, batch: FlowTrade[], now: number): FlowHistory {
  const ids = new Set(batch.map(t => t.id))
  const continuous = previous && now - previous.received < 20_000 && previous.trades.some(t => ids.has(t.id))
  const records = new Map((continuous ? previous.trades : []).map(t => [t.id, t]))
  batch.forEach(t => records.set(t.id, t))
  return {
    trades: [...records.values()].filter(t => t.time >= now - 6 * MINUTE && t.time <= now + 2000),
    since: continuous ? previous.since : Math.min(now, batch[0]?.time ?? now),
    received: now,
  }
}

export function measureFlow(history: FlowHistory | undefined, now: number, failed: boolean) {
  const live = !!history && !failed && now - history.received < 20_000
  let buy = 0, sell = 0, baseBuy = 0, baseSell = 0
  if (live) for (const t of history.trades) {
    if (t.time > now || t.time < now - 6 * MINUTE) continue
    if (t.time >= now - MINUTE) { if (t.buying) buy += t.size; else sell += t.size }
    else { if (t.buying) baseBuy += t.size; else baseSell += t.size }
  }
  const ready = live && now - history.since >= 6 * MINUTE
  return {
    live, ready,
    buyers: live && buy + sell > 0 ? buy / (buy + sell) * 100 : null,
    buySpeed: ready && baseBuy > 0 ? buy / (baseBuy / 5) : null,
    sellSpeed: ready && baseSell > 0 ? sell / (baseSell / 5) : null,
  }
}

// Stream matches and REST backfill may arrive in either order. Deduplicate by
// exchange trade ID and retain every live match received during a backfill.
export function appendFlow(previous: FlowHistory | undefined, batch: FlowTrade[], now: number, since?: number): FlowHistory {
  const records = new Map(previous?.trades.map(trade => [trade.id, trade]))
  for (const trade of batch) records.set(trade.id, trade)
  return {
    trades:[...records.values()].filter(trade => trade.time >= now - 360_000 && trade.time <= now + 2000),
    since:Math.min(previous?.since ?? now, since ?? now),
    received:now,
  }
}

export function oldestFlowTrade(trades: FlowTrade[]): FlowTrade | undefined {
  return trades.reduce<FlowTrade | undefined>((oldest, trade) => !oldest || trade.id < oldest.id ? trade : oldest, undefined)
}
