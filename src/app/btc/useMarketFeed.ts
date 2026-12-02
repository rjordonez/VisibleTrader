import { useEffect, useState } from 'react'

// Seed a new market even when a restoring browser tab initially reports
// hidden. Subsequent polling pauses in the background.
export function useMarketFeed<T>(load: (signal: AbortSignal) => Promise<T>, delay: number) {
  const [state, setState] = useState<{ load?: typeof load; data?: T; failed: boolean }>({ failed: false })
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let pending = false
    let first = true
    async function poll() {
      clearTimeout(timer)
      if (pending || (!first && document.hidden) || controller.signal.aborted) return
      first = false
      pending = true
      try {
        const data = await load(controller.signal)
        if (!controller.signal.aborted) setState({ load, data, failed: false })
      } catch {
        if (!controller.signal.aborted) setState(previous => ({ load, data: previous.load === load ? previous.data : undefined, failed: true }))
      } finally {
        pending = false
        if (!controller.signal.aborted && !document.hidden) timer = setTimeout(poll, delay)
      }
    }
    void poll()
    document.addEventListener('visibilitychange', poll)
    window.addEventListener('pageshow', poll)
    window.addEventListener('focus', poll)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', poll)
      window.removeEventListener('pageshow', poll)
      window.removeEventListener('focus', poll)
    }
  }, [load, delay])
  return state.load === load ? state : { data: undefined, failed: false }
}
