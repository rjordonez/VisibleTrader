import { useEffect, useState, type ReactNode } from 'react'
import { coins } from './coins'
import { CoinPricesContext, type CoinPrice } from './coinPrices'
import { streamPrices } from './priceStream'

// Watchlist, header, chart and prediction all consume the same streamed tick.
export default function CoinPricesProvider({children}: {children: ReactNode}) {
  const [prices, setPrices] = useState<Partial<Record<typeof coins[number]['symbol'], CoinPrice>>>({})
  useEffect(() => streamPrices((symbol, data) => {
    setPrices(previous => ({...previous, [symbol]:{data, failed:false}}))
  }, () => {
    setPrices(previous => Object.fromEntries(coins.map(coin => [coin.symbol, {
      data:previous[coin.symbol]?.data, failed:true,
    }])))
  }), [])
  return <CoinPricesContext.Provider value={prices}>{children}</CoinPricesContext.Provider>
}
