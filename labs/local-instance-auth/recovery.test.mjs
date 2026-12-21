import test from 'node:test'
import assert from 'node:assert/strict'
import {sessionRelay,SessionGone,openInbox} from '../../shared/cli/local-session.mjs'

test('reinitializing does not abort a concurrent expired-session response',async()=>{
  const late=Promise.withResolvers(), switched=Promise.withResolvers(), closed=Promise.withResolvers()
  let opened=0, reads=0
  const relay=sessionRelay('kb',()=>{
    const id=++opened
    return {
      sessionId:String(id),async start(){},async terminateSession(){},
      async close(){
        if(id===1){late.reject(new Error('aborted old request'));closed.resolve()}
      },
      async send(m){
        if(m.method==='initialize')this.onmessage({id:m.id,result:{}})
        if(m.method!=='tools/list')return
        if(id===1){
          if(m.id===3)return late.promise
          throw new SessionGone()
        }
        reads++
        switched.resolve()
      },
    }
  },()=>{})
  await relay.start()
  await relay.send({jsonrpc:'2.0',method:'initialize',id:1})
  const requests=Promise.allSettled([2,3].map(id=>relay.send({jsonrpc:'2.0',method:'tools/list',id})))
  await switched.promise
  late.reject(new SessionGone())
  assert.deepEqual((await requests).map(x=>x.status),['fulfilled','fulfilled'])
  await closed.promise
  assert.equal(reads,2)
  assert.equal(opened,2)
  await relay.close()
})

test('inbox reconnect is abortable and never retries permission failures',async()=>{
  const ac=new AbortController()
  let calls=0
  const pending=openInbox(async()=>{
    calls++
    throw Object.assign(Error('offline'),{code:'ECONNREFUSED'})
  },ac.signal)
  ac.abort()
  await assert.rejects(pending,{name:'AbortError'})
  assert.equal(calls,1)
  const denied=Object.assign(Error('refused'),{code:'EACCES'})
  await assert.rejects(openInbox(async()=>{calls++;throw denied}),denied)
  assert.equal(calls,2)
  const res=await openInbox(async()=>{calls++;return new Response(null,{status:403})})
  assert.equal(res.status,403)
  assert.equal(calls,3)
})

for (const [tool,err,retries] of [
  ['kb_status',new SessionGone(),1],
  ['kb_status',new Error('timeout'),0],
  ['kb_status',new Error('forbidden'),0],
  ['send_to_channel',new SessionGone(),0],
  ['reply',new SessionGone(),0],
  ['new_tool',new SessionGone(),0],
]) {
  test('replay policy: '+tool+' '+(err.message||'expired'),async()=>{
    let calls=0, opened=0
    const relay=sessionRelay(tool.startsWith('kb_')?'kb':'channel',()=>({
      sessionId:String(++opened), async start(){},async close(){},async terminateSession(){},
      async send(m){
        if (m.method==='initialize')this.onmessage({id:m.id,result:{}})
        if (m.method==='tools/call' && ++calls===1) throw err
      },
    }),()=>{})
    await relay.start()
    await relay.send({jsonrpc:'2.0',method:'initialize',id:1})
    const call=relay.send({jsonrpc:'2.0',method:'tools/call',params:{name:tool},id:2})
    if(retries)await call
    else await assert.rejects(call)
    assert.equal(calls,retries+1)
    assert.equal(opened,err instanceof SessionGone?2:1)
    await relay.close()
  })
}
