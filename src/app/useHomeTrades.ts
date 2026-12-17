import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'
import { subscribeWhileVisible } from './visibleRealtime'
import { onTabVisible } from './helpers'
import type { TickerTrade } from './types'

export interface TraderRecord {
  wallet: string
  wallet_name: string | null
  won: number
  lost: number
  net_profit: number
}
interface FeedState {
  key: string
  trades: TickerTrade[]
  records: Map<string, TraderRecord>
  error: boolean
  loading: boolean
}

export function useHomeTrades(tab: 'following' | 'discover', wallets: string[]) {
  const walletKey = JSON.stringify(tab === 'following' ? [...new Set(wallets.map(w => w.toLowerCase()))].sort() : [])
  const key = `${tab}:${walletKey}`
  // Keep loading data stable while a feed's first request is pending. Consumers
  // can synchronize against trades without receiving a new [] on every render.
  const loadingState = useMemo<FeedState>(() => ({
    key, trades: [], records: new Map(), error: false, loading: true,
  }), [key])
  const [state, setState] = useState<FeedState>(loadingState)
  useEffect(() => {
    let cancelled = false
    let pending = false
    let queued = false
    const load = async () => {
      if (cancelled) return
      if (pending) { queued = true; return }
      pending = true
      try {
        const watched = JSON.parse(walletKey) as string[]
        if (tab === 'following' && watched.length === 0) {
          if (!cancelled) setState({ key, trades: [], records: new Map(), error: false, loading: false })
          return
        }
        if (tab === 'discover') {
          const { data, error } = await supabase.from('discover_feed').select('*')
            .order('ts', { ascending: false }).order('id', { ascending: false }).limit(30)
          if (error) throw error
          const trades = (data ?? []) as (TickerTrade & TraderRecord)[]
          if (!cancelled) setState({ key, trades, records: new Map(trades.map(t => [t.wallet.toLowerCase(), t])), loading: false, error: false })
          return
        }
        const recordResult = await supabase.from('leaderboard').select('wallet,wallet_name,won,lost,net_profit').in('wallet', watched)
        if (recordResult.error) throw recordResult.error
        const records = (recordResult.data ?? []) as TraderRecord[]
        const tradeResult = await supabase.from('ticker').select('*').in('wallet', watched)
          .order('epoch', { ascending: false }).order('id', { ascending: false }).limit(30)
        if (tradeResult.error) throw tradeResult.error
        if (!cancelled) setState({ key, trades: (tradeResult.data ?? []) as TickerTrade[], records: new Map(records.map(r => [r.wallet.toLowerCase(), r])), loading: false, error: false })
      } catch {
        if (!cancelled) setState(previous => previous.key === key
          ? { ...previous, loading: false, error: true }
          : { key, trades: [], records: new Map(), loading: false, error: true })
      } finally {
        pending = false
        if (queued && !cancelled) { queued = false; void load() }
      }
    }
    void load()
    const stop = tab === 'discover' ? subscribeWhileVisible(() =>
      supabase.channel('discover-feed', { config: { private: true } })
        .on('broadcast', { event: 'refresh' }, () => void load()), () => void load()) : undefined
    const interval = setInterval(() => { if (document.visibilityState === 'visible') void load() }, 30000)
    const unsubscribe = onTabVisible(() => { void load() })
    return () => { cancelled = true; clearInterval(interval); unsubscribe(); stop?.() }
  }, [key, tab, walletKey])
  return state.key === key ? state : loadingState
}
