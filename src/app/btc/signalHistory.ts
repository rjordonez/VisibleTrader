import type { Venue } from './marketData.ts'
import type { LivePrediction } from './livePrediction.ts'
export type SignalChange = { venue: Venue; round: number; time: number; price: number; direction: LivePrediction['direction'] }
export function recordSignalChange(history: SignalChange[], next: SignalChange): SignalChange[] {
  const previous = history.findLast(item => item.venue === next.venue)
  if (previous && (next.time <= previous.time || (previous.round === next.round && previous.direction === next.direction))) return history
  return [...history.filter(item => item.time >= next.time - 24 * 60 * 60_000), next].slice(-500)
}

const historyKey = (symbol: string) => `${symbol.toLowerCase()}-live-signal-history-v1`
const RETENTION_MS = 24 * 60 * 60_000

type HistoryStorage = Pick<Storage, 'getItem' | 'setItem'>

export function loadSignalHistory(storage: HistoryStorage, now = Date.now(), symbol = 'BTC'): SignalChange[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(historyKey(symbol)) ?? '[]')
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is SignalChange => {
      if (!item || typeof item !== 'object') return false
      const { venue, round, time, price, direction } = item
      return ['Kalshi', 'Polymarket'].includes(venue) && ['Over', 'Under', 'Wait'].includes(direction)
        && Number.isFinite(price) && price > 0 && Number.isSafeInteger(round) && round >= 0 && round % 900_000 === 0
        && Number.isSafeInteger(time) && time >= round && time < round + 900_000
        && time >= now - RETENTION_MS && time <= now
    }).sort((a, b) => a.time - b.time).slice(-500)
  } catch { return [] }
}

export function saveSignalHistory(storage: HistoryStorage, history: SignalChange[], symbol = 'BTC') {
  try { storage.setItem(historyKey(symbol), JSON.stringify(history.slice(-500))) } catch {
    // Storage may be blocked or full; keep the in-memory chart usable.
  }
}

export function groupSignalChanges(history: SignalChange[], interval: number) {
  const step = interval * 60_000
  const groups = new Map<number, SignalChange[]>()
  for (const change of history) {
    const time = Math.floor(change.time / step) * step
    groups.set(time, [...(groups.get(time) ?? []), change])
  }
  return groups
}

// Wait is uncertainty, not a directional reversal. Keep the first call and
// subsequent Over/Under reversals, preserving their original observation points.
export function directionalSignalChanges(history: SignalChange[]) {
  const previous = new Map<Venue, SignalChange>()
  return history.filter(change => {
    if (change.direction === 'Wait') return false
    const last = previous.get(change.venue)
    if (last?.direction === change.direction && last.round === change.round) return false
    previous.set(change.venue, change)
    return true
  })
}
