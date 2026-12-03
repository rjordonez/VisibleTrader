import type { IncomingMessage, ServerResponse } from 'node:http'
// Keep the serverless entry point independent of browser modules and bundler-only imports.
const symbols = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'HYPE']

export default async function cryptoSpot(request: IncomingMessage, response: ServerResponse) {
  response.setHeader('Content-Type', 'application/json')
  response.setHeader('Cache-Control', 'no-store')
  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET')
    response.writeHead(405).end('{"error":"GET required"}')
    return
  }
  const query = new URL(request.url ?? '/', 'http://local').searchParams
  const symbol = query.get('symbol'), view = query.get('view')
  if (!symbols.includes(symbol ?? '') || !['ticker', 'candles', 'trades', 'stats'].includes(view ?? '')) {
    response.writeHead(400).end('{"error":"Invalid crypto feed"}')
    return
  }
  const url = new URL(`https://api.exchange.coinbase.com/products/${symbol}-USD/${view}`)
  for (const key of view === 'candles' ? ['start', 'end', 'granularity'] : view === 'trades' ? ['limit', 'after'] : []) {
    const value = query.get(key)
    if (value !== null) url.searchParams.set(key, value)
  }
  try {
    const upstream = await fetch(url, {headers:{Accept:'application/json'},signal:AbortSignal.timeout(4800)})
    if (!upstream.ok) {
      response.writeHead(upstream.status).end('{"error":"Crypto feed unavailable"}')
      return
    }
    const data = await upstream.json()
    for (const header of ['age', 'date']) {
      const value = upstream.headers.get(header)
      if (value !== null) response.setHeader(header, value)
    }
    response.end(JSON.stringify(data))
  } catch {
    response.writeHead(502).end('{"error":"Crypto feed unavailable"}')
  }
}
