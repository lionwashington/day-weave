import '../../../tests/channel-core/fixtures/isolated-channel.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync,existsSync } from 'node:fs'
import { test } from 'node:test'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { LinkedChannel, ownAddress, type Driver } from '../linked-channel.ts'
import { reconnect, driver } from '../linked-driver.ts'
import { fileURLToPath } from 'node:url'
import { dispatchTargets } from '../../core/src/dispatch.ts'
import { createHttpApp } from '../../core/src/http.ts'
import { runtimeTargetOf } from '../../core/src/targets.ts'
import { callHost } from '../../core/src/antigravity-target.ts'
import { CodexRuntimeManager } from '../../core/src/codex/runtime-manager.ts'
import { startFakeSocketServer } from '../../../tests/codex-app-server/fake-socket-server.mjs'

const secret={owner_number:'+12025550101',service_number:'+12025550102'}
const owner='12025550101@s.whatsapp.net'
const service='12025550102:5@s.whatsapp.net'
const other='12025550103@s.whatsapp.net'
const noop=async()=>{}
const event=(id:string,remoteJid=owner,text='to study: hello')=>({
  key:{id,remoteJid,fromMe:false},messageTimestamp:Math.floor(Date.now()/1000)+1,
  message:{conversation:text}
})
function lab(t:any) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),'wa-linked-'))
  const file=join(root,'link.json')
  const script:{account:string,lookup:string|null,ok:boolean}={account:service,lookup:null,ok:true}
  let hooks:Parameters<Driver>[0]
  const replies:string[]=[]
  const fake:Driver=async h=>{
    hooks=h
    return {
      async connect(){
        if(h.login)h.update({qr:'private-canary'})
        h.update({account:script.account,lid:'731:9@lid'})
      },
      save:async()=>writeFileSync(h.file,'mock-session',{mode:0o600}),
      online:()=>true, close:noop,
      lookup:async()=>script.lookup,
      send:async(to,body)=>{assert.equal(to,owner);replies.push(body);return script.ok},
      typing:noop,media:async()=>{throw Error()},
    }
  }
  const channel=(auth:unknown=secret,selfChat=false)=>new LinkedChannel(root,root,auth,fake,async()=>'',()=>true,selfChat)
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  return {root,channel,script,file,replies,hooks:()=>hooks}
}

const selfAuth={owner_number:secret.owner_number}
const selfEvent=(id:string,body='to main: hi',jid=owner)=>{
  const m=event(id,jid,body)
  m.key.fromMe=true
  return m
}

test('personal number needs explicit opt-in and a matching paired account',async t=>{
  const {channel,script,file}=lab(t)
  assert.throws(()=>channel(selfAuth))
  assert.throws(()=>channel(secret,true))
  assert.throws(()=>channel(selfAuth,'false' as any))
  await assert.rejects(channel(selfAuth,true).login(noop))
  script.account='12025550101:7@s.whatsapp.net'
  await channel(selfAuth,true).login(noop)
  const saved=readFileSync(file,'utf8')
  await assert.rejects(channel().login(noop))
  assert.equal(readFileSync(file,'utf8'),saved)
})

async function flush(p:LinkedChannel) {
  for(let i=0;i<100 && p.statusFields().pending_messages;i++)await delay(10)
  assert.equal(p.statusFields().pending_messages,0)
}

test('linked self-chat → shared dispatcher → Codex: stopall, dedup and priority correction', {timeout:20000},async t=>{
  const {channel,hooks,script,root,replies}=lab(t)
  script.account=owner
  const p=channel(selfAuth,true)
  const socketPath=join(root,'app.sock'),statePath=join(root,'state.json')
  const fakePath=fileURLToPath(new URL('../../../tests/codex-app-server/fake-app-server.mjs',import.meta.url))
  writeFileSync(statePath,JSON.stringify({threads:{sample:{id:'sample',ephemeral:false,path:join(root,'thread'),cwd:root}}}))
  const app=await startFakeSocketServer({socketPath,statePath,fakePath})
  const manager=new CodexRuntimeManager(p,{platform:'whatsapp',externalChatId:'owner',bindingsPath:join(root,'bindings.json')})
  const wait=async (f:()=>boolean)=>{
    for(let n=0;n<250;n++){if(f())return;await delay(15)}
    assert.fail('missing WhatsApp control event: '+replies.join(' | '))
  }
  const seen=(s:string)=>replies.filter(r=>r.includes(s)).length
  const history=()=>JSON.parse(readFileSync(statePath,'utf8')).requests.filter((r:any)=>r.method==='turn/start').map((r:any)=>r.params.input[0].text)
  try {
    await manager.register({name:'study',socketPath,threadId:'sample',cwd:root})
    await p.login(noop)
    await p.startInbound((...args)=>dispatchTargets(p,...args))
    const post=(id:string,text:string)=>hooks().incoming(selfEvent(id,text))
    post('1','to study wait-for-interrupt')
    await wait(()=>history().length===1)
    post('2','discard-me')
    post('2b','remove-just-this')
    post('3','/queue')
    await wait(()=>seen('等待 2 条')===1 && seen('2. remove-just-this')===1)
    post('3b','/queue 2')
    await wait(()=>seen('\nremove-just-this')===1)
    post('3c','/clear 2')
    await wait(()=>seen('已移除序号为 2')===1)
    post('3d','/queue 2')
    await wait(()=>seen('找不到序号为 2')===1)
    post('3e','new-tail')
    post('3f','/queue 2')
    await wait(()=>seen('\nnew-tail')===1)
    post('3g','/clear 2')
    await wait(()=>seen('已移除序号为 2')===2)
    post('4','/stopall')
    post('4','/stopall')
    await wait(()=>seen('Codex turn interrupted.')===1)
    assert.equal(seen('已移除 1 条'),1)
    post('5','wait-for-interrupt')
    await wait(()=>history().length===2)
    post('6','tail')
    post('7','to study: /interrupt corrected')
    await wait(()=>seen('echo:tail')===1)
    assert.deepEqual(history(),['wait-for-interrupt','wait-for-interrupt','corrected','tail'])
    await flush(p)
  } finally {await p.stopInbound();await manager.stop();await app.close()}
})

test('linked self-chat → real ACP host: stale cancels cannot hit console or next user turn',{timeout:25000},async t=>{
  const {channel,hooks,script,root,replies}=lab(t)
  script.account=owner
  const p=channel(selfAuth,true), ka=process.env.KA_HOME!,state=process.env.KA_STATE_DIR!
  const manager=new CodexRuntimeManager(p,{platform:'whatsapp',externalChatId:'owner',bindingsPath:join(root,'bindings.json')})
  const server=createHttpApp(p,manager).listen(0,'127.0.0.1')
  await once(server,'listening')
  const profile=join(root,'profile'),work=join(root,'work'),bin=join(root,'fixture')
  mkdirSync(work)
  mkdirSync(join(profile,'.gemini','antigravity-cli'),{recursive:true,mode:0o700})
  writeFileSync(join(profile,'.gemini/antigravity-cli/settings.json'),'{"useG1Credits":false}')
  writeFileSync(join(profile,'.plan-attested'),'{"class":"Pro","source":"official CLI statusLine.plan_tier"}')
  const fake=fileURLToPath(new URL('../../../labs/antigravity-acp/test/fake-acp.mjs',import.meta.url))
  writeFileSync(bin,'#!/bin/sh\nexec "'+process.execPath+'" "'+fake+'" workbench\n',{mode:0o700})
  const host=fileURLToPath(new URL('../../../workshop/ops/runtimes/antigravity/host.mjs',import.meta.url))
  const agent=spawn(process.execPath,[host,'study',work,'--model','gemini-b'],{stdio:'pipe',
    env:{PATH:process.env.PATH,HOME:root,KA_HOME:ka,KA_STATE_DIR:state,KA_AGY_BIN:bin,KA_AGY_PROFILE:profile,
      KA_CHANNEL_PORT:String((server.address() as any).port)}})
  const closed=once(agent,'close')
  const socket=join(state,'antigravity/study.sock')
  const status=async()=>{
    const res=await callHost(socket,'/status','')
    let data='';for await(const c of res)data+=c
    return JSON.parse(data)
  }
  const wait=async (f:()=>unknown)=>{
    for(let n=0;n<250;n++){if(await f())return;await delay(20)}
    assert.fail('expected ACP state not reached')
  }
  const file=join(work,'submitted.jsonl')
  const turns=()=>existsSync(file)?readFileSync(file,'utf8').split('\n').slice(0,-1).map(s=>JSON.parse(s).text):[]
  try{
    await wait(()=>runtimeTargetOf('study')?.isAlive?.())
    const {generation,id}=await status()
    await p.login(noop)
    await p.startInbound((...args)=>dispatchTargets(p,...args))
    const send=(n:number,text:string)=>hooks().incoming(selfEvent(String(n),'to study: '+text))
    agent.stdin.write('wait\n')
    await wait(()=>turns().length===1)
    send(1,'behind-console')
    await wait(async()=>(await status()).queued===1)
    send(2,'/stop')
    await wait(()=>replies.some(r=>r.includes('已撤回')))
    assert.equal((await status()).source,'pane')
    agent.stdin.write('/cancel\n')
    await wait(async()=>!(await status()).busy)
    send(3,'wait')
    await wait(()=>turns().length===2)
    const requestId='00000000-0000-4000-8000-000000000001'
    for(const gen of [generation,'stale'])await assert.rejects(callHost(socket,'/cancel-turn',gen,{requestId}))
    assert.equal((await status()).busy,true)
    send(4,'wrong-task')
    send(5,'/queue 1')
    await wait(()=>replies.some(r=>r.includes('等待消息 1') && r.includes('\nwrong-task')))
    send(6,'/clear 1')
    await wait(()=>replies.some(r=>r.includes('已移除序号为 1')))
    send(7,'/interrupt revised')
    await wait(()=>replies.some(r=>r.includes('Response: revised')))
    assert.deepEqual(turns(),['wait','wait','revised'])
    assert.equal((await status()).id,id)
  }finally{
    agent.kill('SIGTERM');await closed
    await p.stopInbound();await manager.stop()
    server.closeAllConnections();server.close()
  }
})

test('self-chat: verify owner and reject foreign DMs, echoes and unsupported private payloads',async t=>{
  const {channel,hooks,script,root}=lab(t)
  script.account=owner
  const p=channel(selfAuth,true),calls:any[]=[]
  await p.login(noop)
  await p.startInbound(async(...args)=>{calls.push(args)})
  const post=hooks().incoming
  post(event('not-me'))
  for (const jid of [other,'122@lid','111@g.us','status@broadcast','7@newsletter']){
    const m=selfEvent('x','to study: secret-canary',jid)
    post({...m,key:{...m.key,remoteJidAlt:owner}})
  }
  for (const fields of [{participant:owner},{participantAlt:'731@lid'},{remoteJidAlt:'901@lid'}]){
    post({...selfEvent('spoof'),key:{...selfEvent('spoof').key,...fields}})
  }
  post({...selfEvent('b'),broadcast:true})
  post(selfEvent('echo','[KA] to main: no'))
  for (const message of [{reactionMessage:{text:'to study'}},{protocolMessage:{}},
    {viewOnceMessage:{message:{imageMessage:{caption:'to main'}}}},
    {editedMessage:{message:{conversation:'to study'}}}]){
    post({...selfEvent('unsupported'),message})
  }
  assert.equal(p.statusFields().pending_messages,0)
  assert.equal(p.statusFields().last_message_at,'')
  const m=selfEvent('cmd','to study： lesson','731:2@lid')
  post(m); post(m)
  post({...selfEvent('quote'),message:{extendedTextMessage:{text:'reply',contextInfo:{
    quotedMessage:{conversation:'to main: secret-canary'}}}}})
  post({...selfEvent('image'),message:{imageMessage:{viewOnce:true,caption:'to main'}}})
  post(selfEvent('num','TO 2: ask','12025550101:4@s.whatsapp.net'))
  await flush(p)
  assert.deepEqual(calls.map(c=>c.slice(0,2)),[[['study'],'lesson'],[['study'],'reply'],[['2'],'ask']])
  assert.doesNotMatch(readFileSync(join(root,'routes.json'),'utf8'),/secret-canary|1202555|@lid|lesson/)
  assert.equal(p.statusFields().delivery_failures_total,0)
  await p.stopInbound()
})

test('self-chat uses shared routing: opt in once after upgrade; persist single target and dedup across restart',async t=>{
  const {channel,hooks,script,root}=lab(t)
  script.account=owner
  let p=channel(selfAuth,true)
  await p.login(noop)
  const file=join(root,'routes.json')
  writeFileSync(file,JSON.stringify({last:'legacy',seen:[],next:2,numbers:{legacy:1}}),{mode:0o600})
  const calls:any[]=[]
  const take=async(targets:string[],text:string)=>{calls.push([targets,text])}
  p=channel(selfAuth,true)
  await p.startInbound(take)
  const post=(id:string,text:string)=>hooks().incoming(selfEvent(id,text))
  post('first','private-canary')
  hooks().incoming({...selfEvent('unaddressed'),message:{documentMessage:{}}})
  post('selector','to main')
  post('next','hello')
  post('quote',"'to study")
  post('multi','to study,life: check')
  post('broadcast','to all: announcement')
  post('after','still main')
  post('switch','  2 study')
  await flush(p)
  assert.equal(p.statusFields().delivery_failures_total,0)
  await p.stopInbound()
  assert.doesNotMatch(readFileSync(file,'utf8'),/private-canary|announcement/)
  p=channel(selfAuth,true)
  await p.startInbound(take)
  post('selector','to main')
  post('restart','continued')
  post('num','to 1：hello')
  post('again','later')
  await flush(p)
  assert.deepEqual(calls,[
    [[], ''],[[], ''],[['main'],''],[['main'],'hello'],[['main'],'to study'],
    [['study','life'],'check'],[['all'],'announcement'],[['main'],'still main'],
    [['study'],''],[['study'],'continued'],[['1'],'hello'],[['1'],'later']])
  assert.equal(p.statusFields().self_inbound?.duplicate,1)
  await p.stopInbound()
})

test('Baileys decoder distinguishes phone and LID self stanzas from outbound and incoming DMs',async t=>{
  const {decodeMessageNode}=await import('baileys')
  const {channel,script,hooks}=lab(t)
  const me='12025550101:5@s.whatsapp.net', lid='731:9@lid'
  script.account=me
  const p=channel(selfAuth,true), calls:string[]=[]
  await p.login(noop)
  await p.startInbound(async(_,body)=>{calls.push(body)})
  for(const [id,from,recipient] of [
    ['out',owner,other],['in',other,undefined],['pn',owner,owner],
    ['lid-out','731@lid','17@lid'],['lid-in','17@lid',undefined],['lid','731@lid','731@lid']
  ]){
    const attrs={from:from!,id:id!,t:String(Math.floor(Date.now()/1000)),...(recipient?{recipient}:{})}
    const {fullMessage}=decodeMessageNode({tag:'message',attrs},me,lid)
    hooks().incoming({...fullMessage,message:{conversation:'to study: '+id}})
  }
  await flush(p)
  assert.deepEqual(calls,['pn','lid'])
  await p.stopInbound()
})

test('self-chat wire address check agrees with Baileys decoding; diagnostics contain only counts',async t=>{
  const {decodeMessageNode,cleanMessage,proto}=await import('baileys')
  const {channel,script,hooks}=lab(t)
  const me='12025550101:5@s.whatsapp.net',lid='731:9@lid'
  script.account=me
  const p=channel(selfAuth,true),calls:string[]=[]
  await p.login(noop)
  await p.startInbound(async(_,body)=>{calls.push(body)})
  const post=hooks().incoming
  for (const addr of ['731:3@hosted.lid','731_1:3@lid','12025550101:3@hosted','12025550101_0:3@s.whatsapp.net']){
    assert.ok(ownAddress(addr,me,lid))
    const attrs={from:addr,recipient:addr,id:addr,t:String(Math.floor(Date.now()/1000))}
    const {fullMessage:m}=decodeMessageNode({tag:'message',attrs},me,lid)
    m.message=proto.Message.decode(proto.Message.encode({extendedTextMessage:{text:'to main: test-canary'}}).finish())
    cleanMessage(m,me,lid)
    post(m)
    post(m)
  }
  for(const addr of ['731_1:3@hosted','12025550101@hosted.lid','17:4@hosted.lid','731@g.us',
    '731_1@lid.extra','731_1:abc@lid','731:3@lid@lid','731@@lid','731','']){
    assert.equal(ownAddress(addr,me,lid),false)
    post(selfEvent('other','to main: no',addr))
  }
  post(selfEvent('n','note'))
  post({...selfEvent('b'),key:{...selfEvent('b').key,isViewOnce:true}})
  post({...selfEvent('none'),message:{}})
  post({...selfEvent('old'),messageTimestamp:1})
  await flush(p)
  assert.deepEqual(calls,[...Array(4).fill('test-canary'),'note'])
  const status=p.statusFields()
  assert.deepEqual(status.self_inbound,{notify:22,append_ignored:0,lid_ready:true,offline:0,identity_rejected:10,
    no_payload:1,echo_ignored:0,invalid:1,before_pairing:1,duplicate:4,accepted:5})
  assert.doesNotMatch(JSON.stringify(status),/canary|1202555|731@|@hosted|@lid/)
  await p.stopInbound()
})

test('self-chat: each reply chunk is inert even when echoed after restart with fresh IDs',async t=>{
  const {channel,hooks,script,replies}=lab(t)
  script.account=owner
  let p=channel(selfAuth,true)
  await p.login(noop)
  const calls:string[]=[]
  const receive=async (_:string[],text:string)=>{calls.push(text)}
  await p.startInbound(receive)
  const raw='to main: '+'x'.repeat(4082)+'to study: echo'
  assert.equal(await p.send('owner',raw),null)
  assert.equal(replies.length,2)
  assert.equal(replies.map(x=>x.slice(5)).join(''),raw)
  for (const part of replies) assert.match(part,/^\[KA\] to /)
  const echo=(tag:string)=>replies.forEach((text,i)=>hooks().incoming(selfEvent(tag+i,text)))
  hooks().incoming(selfEvent('accepted'))
  echo('a')
  await flush(p)
  await p.stopInbound()
  p=channel(selfAuth,true)
  await p.startInbound(receive)
  echo('b')
  hooks().incoming(selfEvent('accepted'))
  await flush(p)
  assert.deepEqual(calls,['hi'])
  await p.stopInbound()
})

test('pairing is exclusive and a wrong account cannot replace the saved session',async t=>{
  const {channel,script,file,root}=lab(t)
  assert.throws(()=>channel({...secret,service_number:secret.owner_number}))
  assert.throws(()=>channel({...secret,owner_number:'*'}))
  const p=channel()
  await p.startInbound(noop)
  assert.equal(p.statusFields().connection,'pairing_required')
  assert.ok(await p.send('owner','no session'))
  let count=0
  await p.login(async()=>{count++})
  assert.equal(count,1)
  const saved=readFileSync(file,'utf8')
  assert.doesNotMatch(saved,/1202555|canary|mock-session/)
  assert.equal(statSync(file).mode&0o077,0)
  assert.equal(statSync(join(root,JSON.parse(saved).file)).mode&0o077,0)
  script.account=other
  await assert.rejects(channel().login(noop))
  assert.equal(readFileSync(file,'utf8'),saved)
  script.account=service
  await p.startInbound(noop)
  assert.equal(p.statusFields().paired,true)
  await assert.rejects(channel().login(noop))
  await p.stopInbound()
  const changed=channel({...secret,owner_number:'+12025550103'})
  await changed.startInbound(noop)
  assert.equal(changed.statusFields().ok,false)
  await changed.stopInbound()
})

test('the device library persists and opens private SQLite without a network connection',async t=>{
  const {root}=lab(t)
  const file=join(root,'offline.db')
  writeFileSync(file,'',{mode:0o600})
  for(let i=0;i<2;i++){
    const peer=await driver({file,login:false,update:()=>assert.fail(),incoming:()=>assert.fail()})
    assert.equal(peer.online(),false)
    await peer.save()
    await peer.close()
    assert.equal(statSync(file).mode&0o077,0)
    assert.ok(statSync(file).size>0)
  }
})

test('deny groups, echoes, spoofed & unknown LIDs; dedupe and route across reboots',async t=>{
  const {channel,hooks,script}=lab(t)
  const calls:any[]=[]
  const take=async(...args:any[])=>{calls.push(args)}
  let p=channel()
  await p.login(noop)
  await p.startInbound(take)
  const post=(m:any)=>hooks().incoming(m)
  post(event('group','123@g.us'))
  post(event('broadcast','status@broadcast'))
  post(event('bad',other))
  post(event('digits','12025550101@lid'))
  post({...event('stale'),messageTimestamp:1})
  post({...event('own'),key:{...event('own').key,fromMe:true}})
  post({...event('protocol'),message:{protocolMessage:{}}})
  post({...event('once'),message:{viewOnceMessage:{message:{conversation:'one'}}}})
  post({...event('bad-alt'),key:{...event('bad-alt',other).key,remoteJidAlt:owner}})
  await flush(p)
  assert.deepEqual(calls,[])
  script.lookup=other
  const lid={...event('lid'),key:{...event('lid','1111@lid').key,remoteJidAlt:owner}}
  post(lid)
  await flush(p)
  assert.deepEqual(calls,[])
  script.lookup=owner
  post(lid)
  post(lid)
  await flush(p)
  await p.stopInbound()
  p=channel()
  await p.startInbound(take)
  post(lid)
  post(event('id2',owner,'second'))
  await flush(p)
  assert.deepEqual(calls.map(c=>c.slice(0,2)),[[['study'],'hello'],[['study'],'second']])
  assert.doesNotMatch(JSON.stringify([calls,p.statusFields()]),/1202555|1111@lid|canary/)
  await p.stopInbound()
})

test('transient recovery, disconnect/revocation states and uncertain sends',async t=>{
  const {channel,hooks,replies,script}=lab(t)
  const p=channel()
  await p.login(noop)
  await p.startInbound(noop)
  const update=hooks().update
  const policy=(statusCode:number)=>reconnect({statusCode,initiatedBy:'transport',attempt:1})
  assert.ok(Number(policy(408))>=1000)
  assert.equal(policy(515),100)
  update({closed:408})
  assert.equal(p.statusFields().ok,false)
  assert.ok(await p.send('owner','offline'))
  update({account:service})
  assert.equal(p.statusFields().ok,true)
  assert.ok(await p.send(other,'no'))
  assert.equal(p.resolveReplyTarget(other),null)
  assert.equal(await p.send('owner','recovered'),null)
  script.ok=false
  assert.ok(await p.send('owner','not confirmed'))
  assert.deepEqual(replies,['recovered','not confirmed'])
  for(const status of [440,403,411,516,401]){
    assert.equal(policy(status),false)
    update({closed:status})
    assert.equal(p.statusFields().ok,false)
  }
  assert.equal(p.statusFields().connection,'pairing_required')
  await p.stopInbound()
})
