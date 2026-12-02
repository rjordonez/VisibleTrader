import { useRef, useState } from 'react'
import { ArrowDown, Radio } from 'lucide-react'
import type { Book, Venue } from './marketData'
import { isUpFlow, type WindowFlow, type Fill } from './rallyData'
import { usd, utc } from './format'

const whole = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const shares = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 })
const px = (value: number) => Number((value * 100).toFixed(2)) + '¢'
const clock = (time: number) => new Date(time).toISOString().slice(11,19)
const minute = 60_000
const tradeCount = (n: number) => whole.format(n) + (n === 1 ? ' trade' : ' trades')
const pastAction = (fill: Fill) => fill.action === 'Buy' ? 'Bought' : 'Sold'

function DepthLevels({ title, levels, max, fresh }: {title: string; levels: Book['asks']; max: number; fresh: boolean}) {
  return <div className="btc-depth-levels"><h4>{title}</h4>
    {levels.slice(0,4).map(l => <div key={l.price} className="btc-depth-row">
      <i style={{width: 100 * l.size / max + '%'}}/><span>{px(l.price)}</span><strong>{shares.format(l.size)}</strong>
    </div>)}
    {!levels.length && <small>{fresh ? 'No levels' : 'Awaiting book'}</small>}
  </div>
}

function OpenOrders({book, now, failed}: {book?: Book | null; now: number; failed: boolean}) {
  const fresh = Boolean(book && book.time >= now - 20_000 && book.time <= now + 2000)
  const bids = fresh && book ? book.bids : [], asks = fresh && book ? book.asks : []
  const bid = bids[0]?.price, ask = asks[0]?.price
  const nearBids = bids.filter(b => b.price >= bid - .03 - 1e-8)
  const nearAsks = asks.filter(a => a.price <= ask + .03 + 1e-8)
  const sum = (levels: Book['asks']) => levels.reduce((n,l) => n + l.size,0)
  const bidSize = sum(nearBids), askSize = sum(nearAsks), depth = bidSize + askSize
  const levelMax = Math.max(1, ...nearBids.slice(0,4).map(l => l.size), ...nearAsks.slice(0,4).map(l => l.size))
  const status = fresh && book ? 'As of ' + clock(book.time) + ' UTC' : failed ? 'Book unavailable' : book ? 'Book expired' : 'Waiting for book'
  return <div className="btc-depth-panel">
    <div className="btc-subhead"><strong>Open orders for Up shares</strong><small>{status}</small></div>
    <p className="btc-rally-caption">These orders are waiting for a trade to happen.</p>
    <div className="btc-book-touch"><div><small>Buyers offer</small><strong>{bid !== undefined ? px(bid) : '—'}</strong></div>
      <div><small>Price gap</small><strong>{bid !== undefined && ask !== undefined ? px(ask-bid) : '—'}</strong></div>
      <div><small>Sellers ask</small><strong>{ask !== undefined ? px(ask) : '—'}</strong></div></div>
    <div className="btc-level-grid"><DepthLevels title="Shares to buy" levels={nearBids} max={levelMax} fresh={fresh}/><DepthLevels title="Shares to sell" levels={nearAsks} max={levelMax} fresh={fresh}/></div>
    <p className="btc-depth-total"><b>{fresh ? whole.format(bidSize) : '—'}</b> to buy <span> / </span> <b>{fresh ? whole.format(askSize) : '—'}</b> to sell</p>
    {depth > 0 && <div className="btc-depth-meter" aria-hidden="true"><i style={{width:(bidSize/depth*100)+'%'}}/></div>}
    <small className="btc-coverage">{depth > 0 ? Math.round(100*bidSize/depth)+'% of the shares posted within 3¢ of the best prices are buy orders.' : fresh ? 'No open orders within 3¢ of the best prices.' : 'Waiting for a fresh order book.'}</small>
  </div>
}

export default function Rally({ venue, start, line, fills, flow, threshold, setThreshold, updated, failed, book, now, bookFailed }: {
  venue: Venue; start: number; line: number | null; fills: Fill[]; flow: WindowFlow; threshold: number; setThreshold: (value: number) => void
  updated?: number; failed: boolean; book?: Book | null; now: number; bookFailed: boolean
}) {
  const [selectedMinute, selectMinute] = useState<number | null>(null)
  const [inspected, inspect] = useState<Fill | null>(null)
  const detail = useRef<HTMLDivElement>(null)
  const primaryButton = useRef<HTMLButtonElement>(null)
  const minuteButtons = useRef<HTMLDivElement>(null)
  const { minutes, large, biggest, total } = flow
  const selected = selectedMinute === null ? null : minutes[selectedMinute]
  const visibleFills = selectedMinute === null ? fills : fills.filter(f => Math.floor((f.time-start)/minute) === selectedMinute)
  const observedCount = selected ? selected.count : total.count
  const {up: allUp, down: allDown} = total
  const peak = Math.max(1, ...minutes.map(m => Math.max(m.up,m.down)))
  const status = failed ? 'Trade feed delayed' : updated ? 'Checked ' + clock(updated) + ' UTC' : 'Waiting for trade feed'

  function showMinute(index: number | null) {
    inspect(null)
    selectMinute(index)
  }
  function inspectLargest() {
    if (!biggest) return
    inspect(biggest)
    selectMinute(Math.floor((biggest.time - start) / minute))
    requestAnimationFrame(() => {
      detail.current?.focus({preventScroll: true})
      detail.current?.scrollIntoView({block: 'nearest'})
    })
  }
  function showWindow() {
    if (inspected) primaryButton.current?.focus()
    else minuteButtons.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus()
    showMinute(null)
  }

  return <section id="rally" className="btc-rally" aria-labelledby="rally-title">
    <header className="btc-section-head"><div><h2 id="rally-title"><Radio size={18} aria-hidden="true"/> Rally</h2>
      <p>Follow large trades on {venue} during this 15-minute contract.</p></div></header>
    <div className="btc-rally-overview">
      <div><small>Largest trade seen this window</small>
        {biggest ? <><h3>A trader {pastAction(biggest).toLowerCase()} {usd(biggest.value)} in <em className={biggest.outcome === 'Up' ? 'btc-rise' : 'btc-fall'}>{biggest.outcome}</em> shares</h3>
          <p>{px(biggest.price)} per share · {clock(biggest.time)} UTC</p>
          <p>{biggest.outcome} wins if {venue}’s BTC settlement price finishes {biggest.outcome === 'Up' ? 'at or above' : 'below'} {line === null ? 'the opening line' : usd(line)}.</p>
          <button ref={primaryButton} type="button" className="btc-inspect-trade" aria-controls="rally-minute-detail" onClick={inspectLargest}>Inspect this trade <ArrowDown size={14} aria-hidden="true"/></button></>
          : <h3>{failed ? 'Trade feed delayed' : updated ? 'No trades observed yet' : 'Waiting for trades'}</h3>}</div>
      <div className="btc-window-flow"><small>Direction of all observed trades</small>
        <div className="btc-flow-values"><div><span>Toward Up</span><strong>{updated ? usd(allUp) : '—'}</strong></div>
          <div><span>Toward Down</span><strong>{updated ? usd(allDown) : '—'}</strong></div></div>
        {allUp + allDown > 0 && <div className="btc-direction-bar" aria-hidden="true"><i style={{width: 100 * allUp / (allUp + allDown) + '%'}}/></div>}
        <p>{updated ? tradeCount(total.count)+' observed' : status} · {utc(start)}–{utc(start+minutes.length*minute)} UTC</p>
      </div>
    </div>
    <div className="btc-rally-grid"><div className="btc-tape">
      <div className="btc-subhead"><strong>Trading by minute</strong><small>Select a bar to see its trades</small></div>
      <div className="btc-flow-chart" ref={minuteButtons} role="group" aria-label="Select a minute to inspect its trades">
        {minutes.map((m,i) => {
          const time = start + i*minute
          const description = utc(time)+' UTC, Up '+usd(m.up)+', Down '+usd(m.down)+', '+tradeCount(m.count)
          return <button type="button" key={time} title={description} aria-label={description} aria-pressed={i === selectedMinute}
            disabled={time > now} onClick={() => showMinute(i === selectedMinute ? null : i)}>
            <span><i style={{height:100*m.up/peak+'%'}}/></span><span><i style={{height:100*m.down/peak+'%'}}/></span>
            {threshold > 0 && m.qualifying > 0 && <b/>}
          </button>
        })}
      </div>
      <div className="btc-flow-axis"><span>{utc(start)}</span><span>{utc(start+5*minute)}</span><span>{utc(start+10*minute)}</span><span>{utc(start+15*minute)} UTC</span></div>
      <div className="btc-flow-key"><span>↑ Toward Up</span><span>↓ Toward Down</span>{threshold > 0 && <span>◆ Trade of ${whole.format(threshold)}+</span>}</div>
      <div id="rally-minute-detail" className="btc-minute-detail" ref={detail} tabIndex={-1} role="region" aria-label={inspected ? 'Selected trade details' : 'Minute details'} hidden={!selected}>
        {selected && selectedMinute !== null && <><div>
          {inspected && <><strong>{pastAction(inspected)} {shares.format(inspected.size)} {inspected.outcome} shares at {px(inspected.price)} each</strong>
            <p>{clock(inspected.time)} UTC · {usd(inspected.value)} · {percent.format(inspected.value / (selected.up + selected.down))} of this minute’s observed value</p></>}
          <p>{utc(start+selectedMinute*minute)} UTC · {tradeCount(selected.count)} · {usd(selected.up)} toward Up · {usd(selected.down)} toward Down</p>
        </div><button type="button" onClick={showWindow}>Whole window</button></>}
      </div>
      <div className="btc-subhead btc-trades-head"><strong>{selectedMinute === null ? 'Recent trades' : 'Trades at '+utc(start+selectedMinute*minute)+' UTC'}</strong>
        <label className="btc-size">Minimum trade <select value={threshold} onChange={e=>setThreshold(Number(e.target.value))}>
          {[0,100,500,1000,5000].map(n=><option key={n} value={n}>{n ? '$'+whole.format(n) : 'All sizes'}</option>)}</select></label></div>
      {visibleFills.length > 0 ? <><p className="btc-rally-caption">{tradeCount(visibleFills.length)}{threshold ? ' of $'+whole.format(threshold)+' or more' : ' observed'}{selectedMinute === null && <> · {usd(large.up)} toward Up · {usd(large.down)} toward Down</>}</p>
        <div className="btc-tape-scroll"><table className="btc-quote-table"><thead><tr><th>Time UTC</th><th>Action</th><th>Share price</th><th>Trade value</th></tr></thead>
          <tbody>{visibleFills.slice(0,30).map(t=><tr key={t.id} className={inspected?.id === t.id ? 'btc-inspected-row' : undefined}>
            <th scope="row">{clock(t.time)}</th><td className={isUpFlow(t) ? 'btc-rise' : 'btc-fall'}>{pastAction(t)} {t.outcome}</td>
            <td>{px(t.price)}</td><td title={shares.format(t.size)+' shares'}>{usd(t.value)}{t.wallet && <small>{t.wallet.slice(0,6)}…{t.wallet.slice(-4)}</small>}</td>
          </tr>)}</tbody></table></div></>
        : <div className="btc-tape-empty">{observedCount > 0 ? <><p>No observed trade reached ${whole.format(threshold)} {selected ? 'in this minute' : 'in this window'}.</p>
          <button type="button" onClick={() => setThreshold(0)}>Show {tradeCount(observedCount)} of all sizes</button></>
          : updated ? 'No trades observed in this period yet.' : failed ? 'Trade feed unavailable. Retrying.' : 'Loading public trades…'}</div>}
      <small className="btc-coverage">{visibleFills.length > 30 && 'Showing the latest 30 · '}{status}</small>
    </div><OpenOrders book={book} now={now} failed={bookFailed}/></div>
    <details className="btc-notes"><summary>How Rally counts trades</summary>
      <p>Buying Up or selling Down counts toward Up. Buying Down or selling Up counts toward Down. Each trade is measured in dollars at its execution price. The minimum filters the list and the chart markers. The minute bars and window totals include all observed sizes.</p>
      <p>Rally checks the newest 250 trades and keeps distinct fills for this contract while the page is open. Fast trading can leave gaps. Polymarket publishes the taker’s action and public wallet. Kalshi reports the side taken. A large trade identifies a single execution. The trader’s identity and total position are unavailable on Kalshi.</p>
    </details>
  </section>
}
