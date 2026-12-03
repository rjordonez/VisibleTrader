import { useCallback, useState } from 'react'
import { Search, Layers, Coins, Sparkles } from 'lucide-react'
import { coins, type Coin, type CoinSymbol } from './coins'
import { positive, read } from './marketData'
import { priceUsd } from './format'
import { useMarketFeed } from './useMarketFeed'
import { useCoinPrice } from './coinPrices'

function CoinRow({coin, selected, onSelect}: {coin: Coin; selected: boolean; onSelect: (symbol: CoinSymbol) => void}) {
 const price = useCoinPrice(coin.symbol)
 const stats = useMarketFeed(useCallback(async (signal: AbortSignal) => {
  const data = await read<{open: string}>('/api/crypto-spot?view=stats&symbol=' + coin.symbol, signal)
  const open = positive(data.open)
  if (open === null) throw new Error('Daily opening price unavailable')
  return open
 }, [coin.symbol]), 60_000)
 const current = price.data?.price
 const change = current !== undefined && stats.data !== undefined && !stats.failed ? (current / stats.data - 1) * 100 : null
 const rounded = change === null ? null : Math.round(change * 100) / 100
 return <button className="btc-coin-row" aria-pressed={selected} onClick={()=>onSelect(coin.symbol)} aria-label={`${coin.name} ${coin.symbol}`}>
  <img className="btc-token" src={coin.icon} alt="" width={36} height={36}/>
  <span className="btc-coin-name" title={coin.name}><strong>{coin.name}</strong><small>{coin.symbol}</small></span>
  <span className="btc-coin-quote"><strong>{current === undefined ? '—' : priceUsd(current,coin.precision)}</strong>
   <small className={rounded === null || rounded === 0 ? '' : rounded > 0 ? 'positive' : 'negative'} title="24-hour price change" aria-label={rounded === null ? '24-hour change unavailable' : `24-hour change ${rounded.toFixed(2)} percent`}>
    {rounded === null ? '—' : `${rounded > 0 ? '+' : ''}${rounded.toFixed(2)}%`}
   </small>
  </span>
 </button>
}

export default function CoinList({selected,onSelect}:{selected:CoinSymbol;onSelect:(symbol:CoinSymbol)=>void}) {
 const [query,setQuery]=useState('')
 const [category,setCategory]=useState('All')
 return <aside className="btc-coins" aria-label="Coin selector">
  <label className="btc-coin-search"><Search size={16}/><input aria-label="Search coins" placeholder="Search coins" value={query} onChange={e=>setQuery(e.target.value)}/></label>
  <div className="btc-coin-tabs">{['All','Crypto','Memecoins'].map(c=><button key={c} aria-pressed={category===c} onClick={()=>setCategory(c)}>{c==='All'?<Layers size={13}/>:c==='Crypto'?<Coins size={13}/>:<Sparkles size={13}/>} {c}</button>)}</div>
  <div className="btc-coin-list">{coins.filter(c=>(category==='All'||(category==='Memecoins'?c.meme:!c.meme))&&(c.name+' '+c.symbol).toLowerCase().includes(query.toLowerCase())).map(coin=><CoinRow key={coin.symbol} coin={coin} selected={selected===coin.symbol} onSelect={onSelect}/>)}</div>
 </aside>
}
