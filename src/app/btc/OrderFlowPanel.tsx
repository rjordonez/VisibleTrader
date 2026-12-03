import { ArrowDown, ArrowUp } from 'lucide-react'
import type { measureFlow } from './orderFlow'

export default function OrderFlowPanel({ flow, symbol = 'BTC' }: { symbol?: string; flow: ReturnType<typeof measureFlow> }) {
  const buyers = flow.buyers === null ? null : Math.round(flow.buyers)
  return <div className="btc-order-flow">
    <div className="btc-pressure-labels"><span>Buyers <b className="positive">{buyers === null ? '—' : `${buyers}%`}</b></span><span><b className="negative">{buyers === null ? '—' : `${100 - buyers}%`}</b> Sellers</span></div>
    <div className={'btc-pressure-bar' + (buyers === null ? ' unavailable' : '')} aria-label={buyers === null ? 'Buyer and seller volume unavailable' : `${buyers}% buying, ${100 - buyers}% selling`}><i style={{ width: `${buyers ?? 0}%` }}/></div>
    <small className="btc-flow-source">Coinbase · {symbol} volume · last minute</small>
    <h3>Order flow</h3>
    {([{ name: 'Buying speed', value: flow.buySpeed, buying: true }, { name: 'Selling speed', value: flow.sellSpeed, buying: false }]).map(({ name, value, buying }) => <div className="btc-panel-row" key={name}>
      <span className={'btc-panel-icon ' + (buying ? 'positive' : 'negative')}>{buying ? <ArrowUp size={24}/> : <ArrowDown size={24}/>}</span>
      <div><strong>{name}</strong><small>{!flow.live ? 'Connecting…' : !flow.ready ? 'Loading history…' : 'vs usual, last minute'}</small></div>
      <div className={'btc-speed-value ' + (buying ? 'positive' : 'negative')}><b>{value === null ? '—' : `${value.toFixed(1)}×`}</b><span><i style={{ width: `${value === null ? 0 : Math.min(100, value / 3 * 100)}%` }}/></span></div>
    </div>)}
  </div>
}
