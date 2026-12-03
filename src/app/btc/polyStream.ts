import type { Book } from './marketData'
import type { Fill } from './rallyData'

type Message = Record<string, unknown>
export function updatePolyBook(previous: Book | undefined, message: Message, token: string): Book | undefined {
  const time = Number(message.timestamp)
  if (!Number.isFinite(time) || (previous && time < previous.time)) return previous
  const level = (row: Message) => {
    const price = Number(row.price), size = Number(row.size)
    return price > 0 && price < 1 && Number.isFinite(size) && size >= 0 ? {price,size,time,minimum:0} : null
  }
  if (message.event_type === 'book' && message.asset_id === token && Array.isArray(message.bids) && Array.isArray(message.asks)) {
    const levels = (rows: Message[]) => rows.map(level).filter((l): l is NonNullable<typeof l> => !!l && l.size > 0)
    return {time,bids:levels(message.bids).sort((a,b)=>b.price-a.price), asks:levels(message.asks).sort((a,b)=>a.price-b.price)}
  }
  if (!previous || message.event_type !== 'price_change' || !Array.isArray(message.price_changes)) return previous
  const bids = new Map(previous.bids.map(l=>[l.price,l])), asks = new Map(previous.asks.map(l=>[l.price,l]))
  let changed = false
  for (const change of message.price_changes) {
    if (change.asset_id !== token || !['BUY','SELL'].includes(change.side)) continue
    const l = level(change)
    if (!l) continue
    changed = true
    const side = change.side === 'BUY' ? bids : asks
    if (l.size === 0) side.delete(l.price)
    else side.set(l.price,l)
  }
  return changed ? {time,bids:[...bids.values()].sort((a,b)=>b.price-a.price),asks:[...asks.values()].sort((a,b)=>a.price-b.price)} : previous
}
export function polyStreamFill(message: Message, up: string, down: string): Fill | null {
  if (message.event_type !== 'last_trade_price' || ![up,down].includes(String(message.asset_id)) || !['BUY','SELL'].includes(String(message.side))) return null
  const price = Number(message.price), size = Number(message.size), time = Number(message.timestamp)
  if (!(price > 0 && price < 1 && size > 0 && Number.isFinite(size) && Number.isFinite(time))) return null
  return {id:['ws',message.transaction_hash ?? '',message.asset_id,time,message.side,price,size].join('/'),time,
    action:message.side === 'BUY'?'Buy':'Sell',outcome:message.asset_id === up?'Up':'Down',price,size,value:price*size,wallet:null}
}
