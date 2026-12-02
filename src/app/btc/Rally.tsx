import { useMemo, useState } from 'react'
import type { Book, Venue } from './marketData'
import { isUpFlow, type Fill } from './rallyData'
import { usd } from './format'

const cents = (price: number) => Number((price * 100).toFixed(2)) + '¢'
const shares = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const whole = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

function LargestTrades({ venue, fills, loaded, failed }: { venue: Venue; fills: Fill[]; loaded: boolean; failed: boolean }) {
  const largest = useMemo(() => [...fills].sort((a, b) => b.value - a.value || b.time - a.time).slice(0, 5), [fills])
  if (!largest.length) return <p>{failed ? 'Trade feed unavailable.' : loaded ? 'No trades observed yet.' : 'Loading trades…'}</p>
  const upValue = largest.reduce((sum, trade) => sum + (isUpFlow(trade) ? trade.value : 0), 0)
  const total = largest.reduce((sum, trade) => sum + trade.value, 0)
  const downValue = total - upValue
  const upLeads = upValue > downValue
  const balanced = Math.abs(upValue - downValue) < .005
  return <>
    <div className="btc-tape-head"><h3>{largest.length === 1 ? 'Largest trade' : largest.length + ' largest trades'}</h3>
      <small>{venue} · {whole.format(fills.length)} observed this window{failed && ' · Feed delayed'}</small></div>
    <div className="btc-flow-summary">
      <strong>{balanced ? 'Evenly split between Up and Down' : <>{Math.round(100 * Math.max(upValue, downValue) / total)}% of this value leaned <span className={upLeads ? 'btc-rise' : 'btc-fall'}>{upLeads ? 'Up' : 'Down'}</span></>}</strong>
      <small>{usd(upValue)} toward Up · {usd(downValue)} toward Down</small>
    </div>
    <table className="btc-trades"><thead><tr><th>Trade</th><th>Value</th><th className="btc-shares-col">Shares</th><th>Price</th><th>Time UTC</th></tr></thead>
      <tbody>{largest.map(t => <tr key={t.id}><th scope="row"><span className="btc-trade-action">{t.action === 'Buy' ? 'Bought' : 'Sold'}</span>{' '}
        <span className={t.outcome === 'Up' ? 'btc-rise' : 'btc-fall'}>{t.outcome}</span></th>
        <td>{usd(t.value)}<small className="btc-mobile-shares">{shares.format(t.size)} shares</small></td>
        <td className="btc-shares-col">{shares.format(t.size)}</td><td>{cents(t.price)}</td><td>{new Date(t.time).toISOString().slice(11, 19)}</td></tr>)}</tbody></table>
  </>
}

export default function Rally({ venue, fills, book, now, loaded, failed, bookFailed }: {
  venue: Venue; fills: Fill[]; book?: Book | null; now: number; loaded: boolean; failed: boolean; bookFailed: boolean
}) {
  const [view, setView] = useState<'Trades' | 'Liquidity'>('Trades')
  const fresh = book && book.time >= now - 20_000 && book.time <= now + 2000 ? book : null
  const bid = fresh?.bids[0], ask = fresh?.asks[0]
  return <section className="btc-rally" aria-label={venue + ' trade activity'}>
    <div className="btc-range" role="group" aria-label="Rally view">{(['Trades', 'Liquidity'] as const).map(v =>
      <button type="button" key={v} aria-pressed={view === v} onClick={() => setView(v)}>{v}</button>)}</div>
    {view === 'Trades' ? <LargestTrades venue={venue} fills={fills} loaded={loaded} failed={failed} /> : fresh ? <>
      <p>Open orders for {venue} Up shares within 3¢ of the best prices.</p>
      <dl className="btc-liquidity">{(['bids', 'asks'] as const).map(side => {
        const levels = fresh[side], best = levels[0]?.price
        const size = best === undefined ? 0 : levels.reduce((sum, l) => sum + (Math.abs(l.price - best) <= .03000001 ? l.size : 0), 0)
        return <div key={side}><dt>{side === 'bids' ? 'Buyers offer' : 'Sellers ask'}</dt><dd>{best === undefined ? '—' : cents(best)}</dd><small>{whole.format(size)} shares nearby</small></div>
      })}<div><dt>Spread</dt><dd>{bid && ask ? cents(ask.price - bid.price) : '—'}</dd></div></dl>
    </> : <p>{bookFailed ? 'Order book unavailable.' : 'Waiting for fresh orders.'}</p>}
  </section>
}
