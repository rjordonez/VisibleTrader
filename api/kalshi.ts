import type { IncomingMessage, ServerResponse } from 'node:http'

// Public market data only. Generate requests from the documented contract so
// browser cookies, authorization and browser-specific headers stay local.
const api = 'https://external-api.kalshi.com/trade-api/v2/markets'
const contract = /^KX(BTC|ETH|SOL|XRP|DOGE|BNB|HYPE)15M-[A-Z0-9]+-[0-9]{2}$/
function endpoint(query: URLSearchParams) {
  const view = query.get('view')
  const symbol = query.get('symbol') ?? 'BTC'
  if (!['BTC','ETH','SOL','XRP','DOGE','BNB','HYPE'].includes(symbol)) return null
  const ticker = query.get('ticker') ?? ''
  if (view !== 'markets' && !contract.test(ticker)) return null
  if (view === 'book') return new URL(api + '/' + ticker + '/orderbook')
  const start = Number(query.get('start'))
  if (!Number.isSafeInteger(start) || start <= 0 || start % 900 !== 0) return null
  const close = start + 900
  let url: URL
  if (view === 'markets') {
    url = new URL(api)
    url.search = new URLSearchParams({series_ticker:`KX${symbol}15M`,min_close_ts:String(close-1),max_close_ts:String(close+1),limit:'10'}).toString()
  } else if (view === 'trades') {
    url = new URL(api + '/trades')
    url.search = new URLSearchParams({ticker,min_ts:String(start),max_ts:String(close),limit:'250'}).toString()
  } else if (view === 'candles') {
    url = new URL(api + '/candlesticks')
    url.search = new URLSearchParams({market_tickers:ticker,start_ts:String(start),end_ts:String(Math.min(close,Math.floor(Date.now()/1000))),period_interval:'1'}).toString()
  } else return null
  return url
}

export default async function kalshi(request: IncomingMessage, response: ServerResponse) {
  response.setHeader('Content-Type','application/json')
  response.setHeader('Cache-Control','no-store')
  if (request.method !== 'GET') {
    response.setHeader('Allow','GET')
    response.writeHead(405).end('{"error":"GET required"}')
    return
  }
  const target = endpoint(new URL(request.url ?? '/', 'http://local').searchParams)
  if (!target) {
    response.writeHead(400).end('{"error":"Invalid crypto market request"}')
    return
  }
  try {
    const upstream = await fetch(target, {headers:{Accept:'application/json'},signal:AbortSignal.timeout(4800)})
    if (!upstream.ok) {
      response.writeHead(upstream.status).end('{"error":"Kalshi market feed unavailable"}')
      return
    }
    const data = await upstream.json()
    for (const header of ['age','date']) {
      const value = upstream.headers.get(header)
      if (value !== null) response.setHeader(header,value)
    }
    response.end(JSON.stringify(data))
  } catch {
    response.writeHead(502).end('{"error":"Kalshi market feed unavailable"}')
  }
}
