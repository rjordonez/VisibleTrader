import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import kalshi from './api/kalshi'

export default defineConfig({
  plugins: [react(), {
    name: 'kalshi-public-market-data',
    configureServer(server) { server.middlewares.use('/api/kalshi', kalshi) },
    configurePreviewServer(server) { server.middlewares.use('/api/kalshi', kalshi) },
  }],
  server: {
    proxy: {
      ...Object.fromEntries(Object.entries({
        'poly-trades': 'https://data-api.polymarket.com/v2/trades',
        ticker: 'https://api.exchange.coinbase.com/products/BTC-USD/ticker',
        candles: 'https://api.exchange.coinbase.com/products/BTC-USD/candles',
        book: 'https://clob.polymarket.com/book',
      }).map(([name, url]) => {
        const { origin, pathname } = new URL(url)
        return ['/api/btc/' + name, {
          target: origin, changeOrigin: true,
          rewrite: (path: string) => pathname + new URL(path, origin).search,
        }]
      })),
      '/api/market-image': {
        target: 'https://polymarket-upload.s3.us-east-2.amazonaws.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/market-image/, ''),
      },
      '/api/polymarket': {
        target: 'https://gamma-api.polymarket.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/polymarket/, ''),
      },
    },
  },
})
