import { useEffect, useState } from 'react'
import type { Book } from './marketData'
import { WINDOW_MS } from './marketData'
import { getFills, type Fill } from './rallyData'
import { polyStreamFill, updatePolyBook } from './polyStream'

type State = {key:string; book?:Book; fills:Fill[]; failed:boolean; loaded:boolean}
export function usePolyStream(condition: string | undefined, up: string | undefined, down: string | undefined, start: number) {
  const key = [condition,up,down,start].join('/')
  const [state,setState] = useState<State>({key:'',fills:[],failed:false,loaded:false})
  useEffect(() => {
    if (!condition || !up || !down) return
    let stopped = false, attempt = 0, received = Date.now()
    let socket: WebSocket
    let retry: ReturnType<typeof setTimeout>
    let book: Book | undefined
    const records = new Map<string,Fill>()
    let loaded = false
    let controller = new AbortController()
    const publish = (failed = false) => { if (!stopped) setState({key,book,fills:[...records.values()].sort((a,b)=>b.time-a.time),failed,loaded}) }
    const connect = () => {
      if (stopped) return
      controller.abort()
      controller = new AbortController()
      const signal = controller.signal
      const cutoff = Date.now()
      received = cutoff
      book = undefined
      const current = new WebSocket('wss://ws-subscriptions-clob.polymarket.com/ws/market')
      socket = current
      current.onopen = () => {
        current.send(JSON.stringify({type:'market',assets_ids:[up,down]}))
        void getFills('Polymarket',condition,start,signal).then(fills => {
          if (stopped || signal.aborted) return
          const seed = fills.filter(f=>f.time<=cutoff)
          const earliest = Math.min(cutoff,...seed.map(f=>f.time))
          // Replace overlapping REST/stream history, preserving newer live prints.
          for (const [id,fill] of records) if (fill.time>=earliest && fill.time<=cutoff) records.delete(id)
          for (const fill of seed) records.set(fill.id,fill)
          loaded = true
          publish()
        }).catch(()=>{/* Live prints remain available if historical seeding fails. */})
      }
      current.onmessage = event => {
        if (stopped || socket !== current) return
        received = Date.now()
        if (event.data === 'PONG') return
        let parsed
        try { parsed = JSON.parse(event.data) } catch { return }
        for (const message of Array.isArray(parsed)?parsed:[parsed]) {
          if (!message || message.market !== condition) continue
          attempt = 0
          book = updatePolyBook(book,message,up)
          const fill = polyStreamFill(message,up,down)
          if (fill && fill.time > cutoff && fill.time >= start && fill.time < start+WINDOW_MS && fill.time<=Date.now()+2000) {
            records.set(fill.id,fill)
            loaded = true
          }
          publish()
        }
      }
      current.onerror = () => current.close()
      current.onclose = () => {
        if (stopped || socket !== current) return
        controller.abort()
        publish(true)
        retry = setTimeout(connect,Math.min(30000,1000*2**attempt++))
      }
    }
    connect()
    const heartbeat = setInterval(()=>{
      if (Date.now()-received>25000) socket.close()
      else if (socket.readyState===WebSocket.OPEN) socket.send('PING')
    },10000)
    return ()=>{
      stopped = true
      controller.abort()
      clearTimeout(retry)
      clearInterval(heartbeat)
      socket.onopen=socket.onmessage=socket.onerror=socket.onclose=null
      socket.close()
    }
  },[key,condition,up,down,start])
  return state.key === key ? state : {book:undefined,fills:[],failed:false,loaded:false}
}
