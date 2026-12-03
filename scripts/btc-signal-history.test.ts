import test from 'node:test'
import assert from 'node:assert/strict'
import { loadSignalHistory, saveSignalHistory, recordSignalChange, type SignalChange } from '../src/app/btc/signalHistory.ts'
const first: SignalChange = {venue:'Kalshi',round:0,time:1000,price:59000,direction:'Over'}
test('changes preserve original call time and price, repeated ticks do not add labels',()=>{
 const history=recordSignalChange([],first)
 assert.equal(recordSignalChange(history,{...first,time:2000,price:59100}),history)
 const changed=recordSignalChange(history,{...first,time:3000,price:58900,direction:'Under'})
 assert.deepEqual(changed[0],first)
 assert.equal(changed.length,2)
 assert.equal(recordSignalChange(changed,{...first,time:4000,direction:'Wait'}).length,3)
})
test('venue switching does not create fake transitions and rounds remain separate',()=>{
 let history=recordSignalChange([],first)
 history=recordSignalChange(history,{...first,venue:'Polymarket',time:2000,direction:'Under'})
 assert.equal(recordSignalChange(history,{...first,time:3000}),history)
 assert.equal(recordSignalChange(history,{...first,time:901000,round:900000}).length,3)
})
test('late observations are ignored and history is bounded',()=>{
 const history=recordSignalChange([],first)
 assert.equal(recordSignalChange(history,{...first,time:999,direction:'Under'}),history)
 const old=Array.from({length:500},(_,i)=>({...first,time:i+1000}))
 assert.equal(recordSignalChange(old,{...first,time:3000,direction:'Under'}).length,500)
})

test('stored history survives remounts with both venue histories and original values', async()=>{
 const {loadSignalHistory,saveSignalHistory}=await import('../src/app/btc/signalHistory.ts')
 let saved: string | null=null
 const storage={getItem:()=>saved,setItem:(_key:string,value:string)=>{saved=value}}
 const rows=[first,{...first,venue:'Polymarket' as const,time:2000,direction:'Under' as const}]
 saveSignalHistory(storage,rows)
 assert.deepEqual(loadSignalHistory(storage,3000),rows)
 assert.equal(recordSignalChange(loadSignalHistory(storage,3000),{...first,time:4000}).length,2)
})
test('storage parsing drops expired, future and malformed records', async()=>{
 const {loadSignalHistory}=await import('../src/app/btc/signalHistory.ts')
 const rows=[first,{...first,price:-1},{...first,venue:'Other'},{...first,direction:'Buy'},{...first,time:900000},{...first,time:4000},{...first,round:1}]
 assert.deepEqual(loadSignalHistory({getItem:()=>JSON.stringify(rows),setItem:()=>{}},3000),[first])
 assert.deepEqual(loadSignalHistory({getItem:()=>JSON.stringify([first]),setItem:()=>{}},86402000),[])
 assert.deepEqual(loadSignalHistory({getItem:()=>'{broken',setItem:()=>{}},3000),[])
})
test('blocked browser storage does not break the chart', async()=>{
 const {loadSignalHistory,saveSignalHistory}=await import('../src/app/btc/signalHistory.ts')
 const storage={getItem:():string=>{throw Error('blocked')},setItem:()=>{throw Error('quota')}}
 assert.deepEqual(loadSignalHistory(storage),[])
 assert.doesNotThrow(()=>saveSignalHistory(storage,[first]))
})

test('changes within a candle form one group without discarding history', async()=>{
 const {groupSignalChanges}=await import('../src/app/btc/signalHistory.ts')
 const rows=[first,{...first,time:61000,direction:'Under' as const},{...first,time:121000,direction:'Wait' as const}]
 assert.equal(groupSignalChanges(rows,15).size,1)
 assert.deepEqual(groupSignalChanges(rows,15).get(0),rows)
 assert.equal(groupSignalChanges(rows,1).size,3)
})

test('chart labels retain real directional reversals and ignore Wait chatter', async()=>{
 const {directionalSignalChanges}=await import('../src/app/btc/signalHistory.ts')
 const rows=(['Over','Wait','Over','Under','Wait','Under','Over'] as const).map((direction,i)=>({...first,direction,time:1000+i*1000}))
 assert.deepEqual(directionalSignalChanges(rows),[rows[0],rows[3],rows[6]])
 assert.equal(directionalSignalChanges([...rows,{...first,time:901000,round:900000}]).length,4)
})

test('each coin restores only its own history while preserving legacy BTC history', () => {
 const values = new Map<string,string>()
 const storage = {getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>{values.set(key,value)}}
 saveSignalHistory(storage,[first])
 const eth = {...first,price:1660,direction:'Under' as const}
 saveSignalHistory(storage,[eth],'ETH')
 assert.deepEqual(loadSignalHistory(storage,2000),[first])
 assert.deepEqual(loadSignalHistory(storage,2000,'ETH'),[eth])
 assert.deepEqual(loadSignalHistory(storage,2000,'SOL'),[])
 assert.ok(values.has('btc-live-signal-history-v1'))
})
