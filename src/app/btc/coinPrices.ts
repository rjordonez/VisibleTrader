import { createContext, useContext } from 'react'
import type { CoinSymbol } from './coins'
import type { Point } from './marketData'

export type CoinPrice = {data?: Point; failed: boolean}
export const CoinPricesContext = createContext<Partial<Record<CoinSymbol, CoinPrice>> | null>(null)
const loading: CoinPrice = {failed:false}
export function useCoinPrice(symbol: CoinSymbol): CoinPrice {
  const prices = useContext(CoinPricesContext)
  if (!prices) throw new Error('Coin price provider is missing')
  return prices[symbol] ?? loading
}
