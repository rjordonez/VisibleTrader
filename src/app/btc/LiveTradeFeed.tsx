import { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'
import type { Fill } from './rallyData'
import type { Venue } from './marketData'
import { usd } from './format'

export default function LiveTradeFeed({ fills, now, venue, failed }: {
  fills: Fill[]; now: number; venue: Venue; failed: boolean
}) {
  const pending = useRef<Fill[]>([])
  const seen = useRef(new Map<string, number>())
  const [visible, setVisible] = useState<{fill: Fill; arrived: number}[]>([])
  useEffect(() => {
    const received = Date.now()
    const fresh = fills.filter(fill => fill.time <= received && received-fill.time < 12_000 && !seen.current.has(fill.id))
      .slice().sort((a, b) => a.time-b.time || a.id.localeCompare(b.id))
    fresh.forEach(fill => seen.current.set(fill.id, fill.time))
    for (const [id, time] of seen.current) if (received-time > 60_000) seen.current.delete(id)
    // Pace polling batches into individual arrivals; never replay old trades.
    pending.current = [...pending.current, ...fresh].filter(fill => received-fill.time < 12_000).slice(-8)
  }, [fills])
  useEffect(() => {
    const timer = window.setInterval(() => {
      const arrived = Date.now()
      pending.current = pending.current.filter(fill => arrived-fill.time < 20_000)
      const fill = pending.current.shift()
      if (fill) setVisible(previous => [{fill, arrived}, ...previous].slice(0, 6))
    }, 850)
    return () => window.clearInterval(timer)
  }, [])
  const recent = visible.filter(item => now-item.arrived < 18_000)
  return <div className="btc-live-trades" role="region" aria-label={`${venue} live trades`}>
    {failed && <span className="btc-live-trades-delayed">Trades delayed</span>}
    <div className="btc-live-trades-items">
      {recent.map(({fill, arrived}, index) => <div key={fill.id} className={'btc-live-trade ' + (fill.outcome === 'Up' ? 'over' : 'under')}
        style={{ top: index * 26, opacity: [0.82, 0.6, 0.38, 0.2, 0.08, 0][index] * Math.min(1, (18_000 - (now - arrived)) / 4000) }}>
        {fill.outcome === 'Up' ? <ArrowUp size={14}/> : <ArrowDown size={14}/>}
        <span>{fill.outcome === 'Up' ? 'Over' : 'Under'}</span>
        <strong>{usd(fill.value)}</strong>
      </div>)}
    </div>
  </div>
}
