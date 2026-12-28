import './fixtures/isolated-channel.ts'
import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import {createRequire} from 'node:module'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {join} from 'node:path'
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs'
import {BindingStore} from '../../channels/core/src/bindings.ts'
import {runtimeFailureReason} from '../../channels/core/src/targets.ts'
import {AppServerClient, CodexMessageTooLarge} from '../../channels/core/src/codex/app-server-client.ts'
import {CodexChannelTarget, type CodexChannelEvent} from '../../channels/core/src/codex/channel-target.ts'
import {readBoundTurn, TurnLookupUnsupported} from '../../channels/core/src/codex/turn-reader.ts'
import {CodexRuntimeManager} from '../../channels/core/src/codex/runtime-manager.ts'
import {dispatchTargets} from '../../channels/core/src/dispatch.ts'
import {counters} from '../../channels/core/src/counters.ts'
import {LinkedChannel, type Driver} from '../../channels/whatsapp/linked-channel.ts'

const {WebSocketServer} = createRequire(new URL('../../shared/cli/package.json', import.meta.url))('ws')
const threadId = 'fixture'
const source = {content:'probe', meta:{chat_id:'owner',message_id:'fixture-1'}}
const png = Buffer.from('89504e470d0a1a0a010203','hex')

// A real private WebSocket, client, binding, original-file handling and queue.
// Only the server is synthetic. A full read is forbidden, not just expensive.
type Handler = (req:any,ws:any,send:(value:any)=>void,image:string)=>void
async function socketFixture(t: TestContext, handle: Handler) {
  const dir = mkdtempSync(join(process.env.KA_HOME!, 'case-'))
  process.env.CODEX_HOME = join(dir,'codex')
  const images = join(process.env.CODEX_HOME,'generated_images',threadId)
  mkdirSync(images,{recursive:true})
  const image = join(images,'current.png')
  writeFileSync(image,png,{mode:0o600})
  const run = join(process.env.KA_STATE_DIR!,'local-auth')
  mkdirSync(run,{recursive:true,mode:0o700})
  const path = join(run,'c-'+Date.now()+'.sock')
  const http = createServer()
  const server = new WebSocketServer({server:http})
  const calls:any[] = []
  server.on('connection',(ws:any)=>ws.on('message',(data:Buffer)=>{
    const req = JSON.parse(data.toString())
    calls.push(req)
    const send = (result:any) => ws.send(JSON.stringify({id:req.id,result}))
    if (req.method==='initialized') return
    if (req.method==='initialize' || req.method==='mcpServer/tool/call') return send({})
    assert.equal(req.params.threadId,threadId)
    if (req.method==='thread/resume') {
      assert.equal(req.params.excludeTurns,true)
      return send({thread:{id:threadId,cwd:dir,status:{type:'idle'},turns:[]}})
    }
    if (req.method==='thread/read') assert.equal(req.params.includeTurns,false)
    if (req.method==='thread/turns/list') assert.equal(req.params.limit,1)
    handle(req,ws,send,image)
  }))
  http.listen(path)
  await once(http,'listening')
  t.after(()=>{
    for (const ws of server.clients) ws.terminate()
    server.close()
    http.close()
  })
  return {dir, endpoint:'unix://'+path, count:(method:string)=>calls.filter(r=>r.method===method).length}
}

async function setup(t: TestContext, handle: Handler) {
  const {dir,endpoint,count} = await socketFixture(t,handle)
  const client = new AppServerClient({endpoint,requestTimeoutMs:500})
  const events:CodexChannelEvent[] = []
  const target = new CodexChannelTarget({name:'fixture',platform:'whatsapp',externalChatId:'owner',
    canonicalThreadId:threadId, cwd:dir, client, bindings:new BindingStore(join(dir,'bindings.json')),
    completionPollIntervalMs:25,completionNotificationGraceMs:15,turnInactivityTimeoutMs:2500,
    transportRecoveryTimeoutMs:1100, onEvent:event=>{events.push(event)}})
  t.after(async()=>{
    target.shutdown()
    await client.stop()
  })
  return {client,target,events,count}
}

const started = {turn:{id:'mine',status:'inProgress'}}
const idle = {thread:{id:threadId,status:{type:'idle'}}}
const active = {thread:{id:threadId,status:{type:'active'}}}
const header = {id:'mine',status:'completed'}

test('WhatsApp self-chat → dispatch → WebSocket recovery → one original and one final edit',
    {timeout:8000},async t=>{
  const before = {...counters}
  const {dir,endpoint,count} = await socketFixture(t,({method,params},ws,send,image)=>{
    if (method==='turn/start') { send(started); return ws.close(1011) }
    if (method==='thread/read') return send(idle)
    assert.equal(method,'thread/turns/list')
    if (params.itemsView==='notLoaded') return send({data:[header]})
    send({data:[{...header,items:[
      {type:'agentMessage',text:'final marker',phase:'final_answer'},
      {type:'imageGeneration',id:'first-attempt',status:'failed'},
      {type:'imageGeneration',id:'img',status:'completed',savedPath:image},
    ]}]})
  })
  // Reserved fictional number. No Baileys login, network or production session.
  const number = '+12025550101'
  const owner = number.slice(1)+'@s.whatsapp.net'
  let incoming!: Parameters<Driver>[0]['incoming']
  const edits:string[] = [], previews:string[] = [], files:Buffer[] = [], sends:string[] = []
  const fake:Driver = async h=>{
    incoming=h.incoming
    return {
      connect:async()=>{h.update({account:owner})}, online:()=>true, lookup:async()=>null,
      save:async()=>writeFileSync(h.file,'fixture',{mode:0o600}), close:async()=>{},
      typing:async()=>{}, media:async()=>{throw Error('unexpected attachment download')},
      preview:async(to,text)=>{assert.equal(to,owner); previews.push(text); return 'preview'},
      edit:async(to,key,text)=>{assert.equal(to,owner); assert.equal(key,'preview'); edits.push(text);return true},
      send:async(to,text)=>{assert.equal(to,owner); sends.push(text); return true},
      document:async(to,file)=>{assert.equal(to,owner); files.push(file.bytes); return 'original'},
    }
  }
  const wa = new LinkedChannel(dir,dir,{owner_number:number},fake,async()=>'',()=>true,true)
  const manager = new CodexRuntimeManager(wa,{platform:'whatsapp',bindingsPath:join(dir,'links.json'),externalChatId:'owner'})
  try {
    await manager.register({name:'fixture',cwd:dir,threadId,endpoint})
    await wa.login(async()=>{})
    await wa.startInbound((...args)=>dispatchTargets(wa,...args))
    const msg={key:{id:'probe',remoteJid:owner,fromMe:true},messageTimestamp:Math.floor(Date.now()/1000)+1,
      message:{conversation:'to fixture: synthetic'}}
    incoming(msg)
    incoming(msg)
    for (let i=0;i<250 && (!files.length || wa.statusFields().pending_messages);i++) await sleep(15)
    assert.equal(wa.statusFields().delivery_failures_total,0)
    assert.equal(wa.statusFields().pending_messages,0)
    assert.equal(count('turn/start'),1)
    assert.equal(count('thread/resume'),2)
    assert.equal(previews.length,1)
    assert.deepEqual(sends,[])
    assert.equal(edits.filter(s=>s.includes('final marker')).length,1)
    assert.deepEqual(files,[png])
    assert.doesNotMatch(edits.join(''),/附件未全部确认/)
    assert.equal(counters.filesRejected,before.filesRejected)
    assert.equal(counters.filesAccepted,before.filesAccepted+1)
    assert.equal(counters.repliesFailed,before.repliesFailed)
    assert.equal(counters.replies,before.replies+1)
    assert.equal(counters.codexImageFailureTurns,before.codexImageFailureTurns+1)
    assert.equal(manager.registrations()[0].alive,true)
  } finally {await wa.stopInbound(); await manager.stop()}
})

test('disconnect: recover only accepted turn, one image + one answer, keep newer TUI busy',async t=>{
  let full = 0
  const {target,events,count} = await setup(t,({method,params},ws,send,image)=>{
    if (method==='turn/start') {
      send(started)
      return ws.close(1011)
    }
    if (method==='thread/read') return send(active)
    assert.equal(method,'thread/turns/list')
    if (!params.cursor) {
      assert.equal(params.itemsView,'notLoaded')
      return send({data:[{id:'other',status:'inProgress'}],nextCursor:'next'})
    }
    assert.equal(params.cursor,'next')
    if (params.itemsView==='notLoaded') return send({data:[header]})
    full++
    send({data:[{...header,items:[
      {type:'agentMessage',text:'correct',phase:'final_answer'},
      {type:'imageGeneration',id:'img',status:'completed',savedPath:image,result:'not-file-bytes'},
    ]}]})
  })
  await target.deliver(source)
  assert.equal(count('turn/start'),1)
  assert.equal(count('thread/resume'),2)
  assert.equal(full,1)
  const finals = events.filter(e=>e.type==='final')
  assert.equal(finals.length,1)
  assert.equal(finals[0].text,'correct')
  assert.equal(finals[0].originals?.files.length,1)
  assert.deepEqual(finals[0].originals?.files[0].bytes,png)
  assert.equal(target.isBusy(),true)
})

test('quiet activity uses status only; page shift retries a read, never the mutation',async t=>{
  let reads = 0, details = 0
  const {target,events,count} = await setup(t,({method,params},ws,send)=>{
    if (method==='turn/start') return send(started)
    if (method==='thread/read') return send(++reads<=2 ? active : idle)
    assert.ok(reads>2)
    if (params.itemsView==='notLoaded') return send({data:[header]})
    if (++details===1) return send({data:[{id:'foreign',status:'completed',items:[{type:'agentMessage',text:'foreign'}]}]})
    send({data:[{...header,items:[{type:'agentMessage',text:'right'}]}]})
  })
  await target.deliver(source)
  assert.equal(count('turn/start'),1)
  assert.equal(details,2)
  assert.deepEqual(events.filter(e=>e.type==='final').map(e=>e.text),['right'])
})

test('an oversized single message fails once and a subsequent delivery uses the same thread',async t=>{
  let turn = 0
  const {target,count,events} = await setup(t,({method},ws,send)=>{
    if (method==='turn/start') {
      send(started)
      if (++turn===1) return ws.close(1009,'private-marker')
      ws.send(JSON.stringify({method:'turn/completed',params:{threadId,
        turn:{...header,items:[{type:'agentMessage',text:'ok'}]}}}))
    }
  })
  await assert.rejects(target.deliver(source),CodexMessageTooLarge)
  assert.equal(count('turn/start'),1)
  assert.equal(count('thread/resume'),1)
  assert.equal(events.filter(e=>e.type==='error').length,1)
  assert.equal(runtimeFailureReason(new CodexMessageTooLarge()),'Codex response too large; not retried')
  await target.deliver(source)
  assert.equal(count('turn/start'),2)
  assert.deepEqual(events.filter(e=>e.type==='final').map(e=>e.text),['ok'])
})

test('lost connection while resuming, then active turn finishes via notifications',async t=>{
  let attempts = 0
  const {target,count,events} = await setup(t,({method,params},ws,send)=>{
    if (method==='turn/start') { send(started); return ws.close(1011) }
    if (method==='thread/read') {
      if (++attempts===1) return ws.close(1011)
      return send(active)
    }
    assert.equal(params.itemsView,'notLoaded')
    send({data:[started.turn]})
    ws.send(JSON.stringify({method:'turn/completed',params:{threadId,
      turn:{...header,items:[{type:'agentMessage',text:'done'}]}}}))
  })
  await target.deliver(source)
  assert.equal(count('thread/resume'),3)
  assert.equal(count('turn/start'),1)
  assert.equal(count('thread/turns/list'),1)
  assert.deepEqual(events.filter(e=>e.type==='final').map(e=>e.text),['done'])
})

test('unsupported lookup never falls back to a full read or includes the provider error',async t=>{
  const {target,count} = await setup(t,({method,id},ws,send)=>{
    if (method==='turn/start') return send(started)
    if (method==='thread/read') return send(idle)
    ws.send(JSON.stringify({id,error:{code:-32601,message:'private-marker'}}))
  })
  await assert.rejects(target.deliver(source), (e:any) => e instanceof TurnLookupUnsupported &&
    !runtimeFailureReason(e).includes('private-marker') && !e.message.includes('private-marker'))
  assert.equal(count('turn/start'),1)
  assert.equal(count('thread/turns/list'),1)
})

test('disconnect before acceptance cannot resubmit an ambiguous start',async t=>{
  const {target,events,count} = await setup(t,({method},ws)=>{
    assert.equal(method,'turn/start')
    ws.close(1011)
  })
  await assert.rejects(target.deliver(source))
  assert.equal(count('turn/start'),1)
  assert.equal(count('thread/resume'),1)
  assert.equal(events.filter(e=>e.type==='error').length,1)
  assert.equal(events.some(e=>e.type==='final'),false)
})

test('a lost read has a recovery deadline and does not trigger another resume', {timeout:4000},async t=>{
  const {target,events,count} = await setup(t,({method},ws,send)=>{
    if (method==='turn/start') {send(started);return ws.close(1011)}
    assert.equal(method,'thread/read') // withhold the response
  })
  await assert.rejects(target.deliver(source),/connection was lost/)
  assert.equal(count('turn/start'),1)
  assert.equal(count('thread/resume'),2)
  assert.equal(count('thread/read'),1)
  assert.equal(events.filter(e=>e.type==='error').length,1)
})

test('a too-large response during recovery cannot start a reconnect loop',async t=>{
  const {target,events,count} = await setup(t,({method},ws,send)=>{
    if (method==='turn/start') {send(started);return ws.close(1011)}
    if (method==='thread/read') return send(idle)
    ws.close(1009,'payload marker')
  })
  await assert.rejects(target.deliver(source),CodexMessageTooLarge)
  assert.equal(count('turn/start'),1)
  assert.equal(count('thread/resume'),2)
  assert.equal(count('thread/turns/list'),1)
  assert.equal(events.filter(e=>e.type==='error').length,1)
})

for (const variant of ['wrong-thread','repeated-cursor','many-pages','cancelled','wrong-detail','expired']) {
  test('bounded lookup refuses '+variant,async()=>{
    let calls=0, pages=0, stopped=false
    const client = {async request(method:string, params:any) {
      calls++
      if (method==='thread/read') return variant==='wrong-thread' ? {thread:{id:'other'}} : idle
      pages++
      assert.equal(params.limit,1)
      if (variant==='cancelled') stopped=true
      if (variant==='wrong-detail' && pages===2) return {data:[{...header,id:'another',items:[]}]}
      assert.equal(params.itemsView,'notLoaded')
      if (variant==='cancelled' || variant==='wrong-detail') return {data:[header]}
      return {data:[{id:'other'}],nextCursor:variant==='repeated-cursor'?'repeat':String(pages)}
    }}
    const result = await readBoundTurn(client,threadId,'mine',()=>stopped,variant==='expired'?0:Date.now()+3000)
    assert.equal(result,undefined)
    assert.equal(calls,({'wrong-thread':1,'repeated-cursor':3,'many-pages':9,'cancelled':2,'wrong-detail':3,'expired':0} as Record<string,number>)[variant])
  })
}
