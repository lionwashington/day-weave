import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Receipts} from '../receipts.ts'
import {WhatsAppProgress} from '../progress.ts'

test('local success is not acceptance; only matching server ACKs confirm DM, edits and originals',async()=>{
  const a=new Receipts()
  const key={id:'message'}
  for(const refusal of [false,true]){
    const result=a.confirm('owner',key.id,1000,async()=>({key}))
    a.ack({id:key.id,from:'other'})
    a.ack({id:'wrong',from:'owner'})
    a.ack({id:key.id,from:'owner',...(refusal?{error:'403'}:{})})
    assert.deepEqual(await result,refusal?null:key)
  }
  await assert.rejects(a.confirm('owner','lost',5,async()=>({key:{id:'lost'}})),/unknown/)
  const closed=a.confirm('owner','closed',1000,async()=>({key:{id:'closed'}}))
  a.close()
  await assert.rejects(closed,/unknown/)
  await assert.rejects(a.confirm('owner','err',1000,async()=>{throw Error('fixture')}),/unknown/)
})
test('an error child in an otherwise matching ACK is a refusal, not acceptance',async()=>{
  const receipts=new Receipts(),key={id:'fixture'}
  const result=receipts.confirm('owner',key.id,500,async()=>({key}))
  receipts.ack({id:key.id,from:'owner'},[{tag:'error',attrs:{code:'403'}}])
  assert.equal(await result,null)
})
test('rejected edit falls back once; ambiguous edits never retry',async()=>{
  let sent=0
  const fallback=async()=>{sent++;return null}
  const rejected=new WhatsAppProgress('…',async()=>false)
  assert.equal(await rejected.finish('final',fallback),null)
  assert.equal(sent,1)
  const lost=new WhatsAppProgress('…',async()=>{throw Error('timeout')})
  assert.match((await lost.finish('final',fallback))!,/not confirmed/)
  assert.equal(sent,1)
})
test('long turns can renew previews, and stop heartbeat on finish',async t=>{
  t.mock.timers.enable({apis:['Date','setInterval'],now:1000})
  let renews=0,edits=0
  const p=new WhatsAppProgress('pending',async()=>{edits++;return true},new AbortController().signal,
    async()=>{renews++;return true})
  for(let i=0;i<27;i++){t.mock.timers.tick(30_000);await Promise.resolve()}
  assert.equal(renews,1)
  assert.equal(await p.finish('answer',async()=>assert.fail()),null)
  const before=edits
  t.mock.timers.tick(3600_000)
  assert.equal(edits,before)
  assert.equal(renews,1)
})
