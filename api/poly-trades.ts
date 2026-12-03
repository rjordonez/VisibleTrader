import type { IncomingMessage, ServerResponse } from 'node:http'

// Fetch public trades without forwarding browser cookies or origin headers.
export default async function polyTrades(request: IncomingMessage, response: ServerResponse) {
  response.setHeader('Content-Type', 'application/json')
  response.setHeader('Cache-Control', 'no-store')
  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET')
    response.writeHead(405).end('{"error":"GET required"}')
    return
  }
  const condition = new URL(request.url ?? '/', 'http://local').searchParams.get('condition')
  if (!condition || !/^0x[a-fA-F0-9]{64}$/.test(condition)) {
    response.writeHead(400).end('{"error":"Invalid market condition"}')
    return
  }
  const url = new URL('https://data-api.polymarket.com/v2/trades')
  url.search = new URLSearchParams({condition, taker_only:'true', limit:'250', _t:String(Math.floor(Date.now()/6000))}).toString()
  try {
    const upstream = await fetch(url, {
      headers: {Accept:'application/json', 'Cache-Control':'no-cache'},
      signal: AbortSignal.timeout(4800),
    })
    if (!upstream.ok) {
      response.writeHead(upstream.status).end('{"error":"Polymarket trades unavailable"}')
      return
    }
    const data = await upstream.json()
    if (!data || typeof data !== 'object' || !('data' in data) || !Array.isArray(data.data)) throw new Error('Invalid trade response')
    response.end(JSON.stringify(data))
  } catch {
    response.writeHead(502).end('{"error":"Polymarket trades unavailable"}')
  }
}
