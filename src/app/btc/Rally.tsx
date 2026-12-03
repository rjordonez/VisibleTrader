import { useMemo, useState } from 'react'
import type { Book, Venue } from './marketData'
import { type Fill } from './rallyData'
import { usd } from './format'

const cents = (price: number) => Number((price * 100).toFixed(2)) + '¢'
const shares = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const whole = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

function LargestTrades({ venue, fills, loaded, failed }: { venue: Venue; fills: Fill[]; loaded: boolean; failed: boolean }) {
  const largest = useMemo(() => [...fills].sort((a, b) => b.time - a.time).slice(0, 50), [fills])
  if (!largest.length) return <p>{failed ? 'Trade feed unavailable.' : loaded ? 'No trades observed yet.' : 'Loading trades…'}</p>
  return <>
    <div className="btc-tape-head"><h3>Recent trades</h3><small>{venue} · {whole.format(fills.length)} observed{failed && ' · Feed delayed'}</small></div>
    <table className="btc-trades"><thead><tr><th>Trade</th><th>Value</th><th className="btc-shares-col">Shares</th><th>Price</th><th>Time UTC</th></tr></thead>
      <tbody>{largest.map(t => <tr key={t.id}><th scope="row"><span className="btc-trade-action">{t.action === 'Buy' ? 'Bought' : 'Sold'}</span>{' '}
        <span className={t.outcome === 'Up' ? 'btc-rise' : 'btc-fall'}>{t.outcome}</span></th>
        <td>{usd(t.value)}<small className="btc-mobile-shares">{shares.format(t.size)} shares</small></td>
        <td className="btc-shares-col">{shares.format(t.size)}</td><td>{cents(t.price)}</td><td>{new Date(t.time).toISOString().slice(11, 19)}</td></tr>)}</tbody></table>
  </>
}

export default function Rally({ venue, fills, book, now, loaded, failed, bookFailed, initialView = 'Trades' }: {
  initialView?: 'Trades' | 'Liquidity'
  venue: Venue; fills: Fill[]; book?: Book | null; now: number; loaded: boolean; failed: boolean; bookFailed: boolean
}) {
  const [view, setView] = useState<'Trades' | 'Liquidity'>(initialView)
  const fresh = book && book.time >= now - 20_000 && book.time <= now + 2000 ? book : null
  const bid = fresh?.bids[0], ask = fresh?.asks[0]
  return <section className="btc-rally" aria-label={venue + ' trade activity'}>
    <div className="btc-range" role="group" aria-label="Rally view">{(['Trades', 'Liquidity'] as const).map(v =>
      <button type="button" key={v} aria-pressed={view === v} onClick={() => setView(v)}>{v}</button>)}</div>
    {view === 'Trades' ? <LargestTrades venue={venue} fills={fills} loaded={loaded} failed={failed} /> : fresh ? <>
      <div className="btc-book-caption">{venue} · Up shares</div>
      <div className="btc-book-columns"><span>Price</span><span>Shares</span><span>Total (USD)</span></div>
      {(['asks','bids'] as const).map(side => {
        let cumulative = 0
        const rows = fresh[side].slice(0,12).map(level => ({...level,total:(cumulative += level.size * level.price)}))
        const max = rows.at(-1)?.total || 1
        if (side === 'asks') rows.reverse()
        return <div key={side} className={'btc-depth '+side}>
          {side === 'bids' && <div className="btc-book-mid"><strong>{bid && ask ? cents((bid.price+ask.price)/2) : '—'}</strong><span>Spread {bid && ask ? cents(ask.price-bid.price) : '—'}</span></div>}
          {rows.map(level=><div className="btc-depth-row" key={level.price}><span className="btc-depth-fill" style={{width:100*level.total/max+'%'}}/><strong>{cents(level.price)}</strong><span>{shares.format(level.size)}</span><span>{usd(level.total)}</span></div>)}
        </div>
      })}
    </> : <p>{bookFailed ? 'Order book unavailable.' : 'Waiting for fresh orders.'}</p>}
  </section>
}
