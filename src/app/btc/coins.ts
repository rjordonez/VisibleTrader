export const coins = [
  {symbol:'BTC',name:'Bitcoin',icon:'/icons/coins/btc.png',color:'#f7931a',meme:false,precision:2},
  {symbol:'ETH',name:'Ethereum',icon:'/icons/coins/eth.png',color:'#777fbd',meme:false,precision:2},
  {symbol:'SOL',name:'Solana',icon:'/icons/coins/sol.png',color:'#8b5cf6',meme:false,precision:3},
  {symbol:'XRP',name:'XRP',icon:'/icons/coins/xrp.png',color:'#e7e7eb',meme:false,precision:5},
  {symbol:'DOGE',name:'Dogecoin',icon:'/icons/coins/doge.png',color:'#c6a843',meme:true,precision:6},
  {symbol:'BNB',name:'BNB',icon:'/icons/coins/bnb.png',color:'#f3ba2f',meme:false,precision:2},
  {symbol:'HYPE',name:'Hyperliquid',icon:'/icons/coins/hype.png',color:'#90e0cf',meme:false,precision:3},
] as const
export type Coin = typeof coins[number]
export type CoinSymbol = Coin['symbol']
