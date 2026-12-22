import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { LinkedChannel, type Driver } from '../linked-channel.ts'
import { reconnect, driver } from '../linked-driver.ts'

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
        h.update({account:script.account})
      },
      save:async()=>writeFileSync(h.file,'mock-session',{mode:0o600}),
      online:()=>true, close:noop,
      lookup:async()=>script.lookup,
      send:async(to,body)=>{assert.equal(to,owner);replies.push(body);return script.ok},
      typing:noop,media:async()=>{throw Error()},
    }
  }
  const channel=(auth=secret)=>new LinkedChannel(root,root,auth,fake,async()=>'',()=>true)
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  return {root,channel,script,file,replies,hooks:()=>hooks}
}

async function flush(p:LinkedChannel) {
  for(let i=0;i<100 && p.statusFields().pending_messages;i++)await delay(10)
  assert.equal(p.statusFields().pending_messages,0)
}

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
