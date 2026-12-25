import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'

test('legacy Lark downloads resolve relative receipts and cannot reuse an unrelated or empty file',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'lark-original-'))
  const env={...process.env}
  t.after(()=>{process.env=env;rmSync(dir,{recursive:true,force:true})})
  Object.assign(process.env,{KA_HOME:dir,KA_CONFIG_DIR:dir,KA_DAEMON_DATA_DIR:dir,LARK_MOCK_DIR:dir,
    PATH:fileURLToPath(new URL('./mock-bin/',import.meta.url))+':/usr/bin:/bin'})
  const bin=join(dir,'lark-cli')
  copyFileSync(new URL('./fake-lark-cli.sh',import.meta.url),bin)
  chmodSync(bin,0o700)
  writeFileSync(join(dir,'config.yaml'),JSON.stringify({channels:{lark:{lark_cli_bin:bin}}}))
  writeFileSync(join(dir,'secrets.yaml'),JSON.stringify({channels:{lark:{self_open_id:'fixture',groups:{chat:{name:'a'}}}}}))
  const {initLark,larkPlatform}=await import(new URL('../lark-platform.ts?download',import.meta.url).href)
  initLark()
  const fetch=()=>larkPlatform.fetchAttachment({channel:'alpha',messageId:'same-id',kind:'file',key:'file_a',resType:'file'})
  const data=join(dir,'resource.bin')
  writeFileSync(data,'first')
  writeFileSync(join(dir,'relative-result'),'')
  const initial=await fetch()
  assert.equal(isAbsolute(initial),true)
  assert.equal(statSync(initial).mode & 0o777,0o600)
  writeFileSync(data,'second')
  const next=await fetch()
  assert.notEqual(initial,next)
  assert.equal(readFileSync(initial,'utf8'),'first')
  assert.equal(readFileSync(next,'utf8'),'second')
  writeFileSync(join(dir,'unrelated-result'),'')
  assert.equal(await fetch(),'')
  rmSync(join(dir,'unrelated-result'))
  writeFileSync(data,'')
  assert.equal(await fetch(),'')
  assert.equal(readdirSync(join(dir,'attachments','alpha')).length,2)
})

test('fast and slow groups poll independently, without cross-chat dedup or overlapping turns',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'lark-groups-'))
  const oldEnv={...process.env}
  t.after(()=>{process.env=oldEnv;rmSync(dir,{recursive:true,force:true})})
  Object.assign(process.env,{KA_HOME:dir,KA_CONFIG_DIR:dir,KA_DAEMON_DATA_DIR:dir,LARK_MOCK_DIR:dir,
    PATH:fileURLToPath(new URL('./mock-bin/',import.meta.url))+':/usr/bin:/bin'})
  const bin=join(dir,'lark-cli')
  copyFileSync(new URL('./fake-lark-cli.sh',import.meta.url),bin)
  chmodSync(bin,0o700)
  const {initLark,larkPlatform:platform}=await import(new URL('../lark-platform.ts?group-clocks',import.meta.url).href)
  const {registerRuntimeTarget,unregisterRuntimeTarget}=await import('../../core/src/targets.ts')
  registerRuntimeTarget({name:'one',runtime:'codex',async deliver(){}})
  t.after(()=>unregisterRuntimeTarget('one'))
  const groups={fast:{name:'a',poll_interval_seconds:2},slow:{name:'b'}}
  writeFileSync(join(dir,'secrets.yaml'),JSON.stringify({channels:{lark:{self_open_id:'sender',groups}}}))
  const config=(page_size:number)=>writeFileSync(join(dir,'config.yaml'),JSON.stringify({
    channels:{lark:{lark_cli_bin:bin,poll_interval_seconds:180,page_size}},
  }))
  const publish=(group:string,mid:string)=>writeFileSync(join(dir,group+'.json'),JSON.stringify({ok:true,data:{messages:[
    {message_id:mid,content:'to '+group+': hello',sender:{id:'sender'},create_time:'2033-01-01 01:01'},
  ]}}))
  for(const group of Object.keys(groups))publish(group,'same')
  config(100)
  initLark()
  const timers=new Map<number,()=>void>()
  t.mock.method(globalThis,'setInterval',(fn,ms)=>{timers.set(ms,fn);return {}})
  const messages:string[]=[]
  const now=Date.now()
  let clock=now
  t.mock.method(Date,'now',()=>clock)
  async function until(ok:()=>boolean){
    for(let i=0;i<150&&!ok();i++)await wait(20)
    assert.ok(ok())
  }
  platform.startInbound(async (targets:string[],_text:string,meta:any)=>{
    messages.push([meta.chat_id,targets[0],meta.message_id].join(':'))
  })
  await until(()=>platform.statusFields().lark_groups_checked===2)
  assert.deepEqual(messages.sort(),['fast:fast:same','slow:slow:same'])
  assert.deepEqual([...timers.keys()].sort((a,b)=>a-b),[2000,180000])
  clock+=121000
  assert.equal(platform.statusFields().inbound_health,'stale')
  publish('fast','updated')
  publish('slow','later')
  timers.get(2000)!()
  timers.get(2000)!()
  await until(()=>platform.statusFields().inbound_health==='healthy')
  assert.deepEqual(messages,['fast:fast:same','slow:slow:same','fast:fast:updated'])
  timers.get(180000)!()
  await until(()=>messages.length===4)
  assert.equal(messages[3],'slow:slow:later')
  for(const bad of [0,-1,0.5,101]){
    config(bad)
    assert.throws(initLark,/page size/)
  }
})

test('disconnect after pending album does not resurrect it; unconfigured groups stay dormant', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-carry-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const mockBin = fileURLToPath(new URL('./mock-bin/',import.meta.url))
  Object.assign(process.env, {KA_HOME:dir, KA_CONFIG_DIR:dir, KA_DAEMON_DATA_DIR:dir, LARK_MOCK_DIR:dir,
    PATH:mockBin+':/usr/bin:/bin'})
  const bin = join(dir, 'lark-cli')
  copyFileSync(new URL('./fake-lark-cli.sh', import.meta.url), bin)
  chmodSync(bin, 0o700)
  const {initLark, larkPlatform: platform} = await import('../lark-platform.ts')
  const {registerRuntimeTarget, unregisterRuntimeTarget} = await import('../../core/src/targets.ts')
  const config = (interval:unknown) => writeFileSync(join(dir,'config.yaml'), JSON.stringify({
    channels:{lark:{lark_cli_bin:bin, poll_interval_seconds:interval}},
  }))
  writeFileSync(join(dir,'secrets.yaml'), JSON.stringify({
    channels:{lark:{self_open_id:'user', groups:{chat:{name:'group'}}}},
  }))
  for (const bad of ['bad', 0, -1, 3_000_000]) {
    config(bad)
    assert.throws(initLark, /poll interval/)
  }
  config(1)
  const time = '2031-01-01 10:00'
  const ts = new Date(time.replace(' ', 'T')).getTime()
  const carried = [1,2].map(pos=>({
    ts, pos, mid:'i'+pos, sender:'owner', text:'', att:{kind:'image',key:'k'+pos,messageId:'i'+pos,resType:'image'},
  }))
  const state = join(dir,'state.json')
  writeFileSync(state,JSON.stringify({
    last_seen_msg_time:{chat:new Date(ts).toISOString()}, last_target_by_chat:{chat:'main'},
    pending_image_batches:{chat:carried,removed:carried},
  }))
  const next = {message_id:'next',message_position:'3',sender:{id:'user'},create_time:time,content:'message'}
  writeFileSync(join(dir,'chat.json'),JSON.stringify({ok:true,data:{messages:[next,next]}}))
  initLark()
  assert.equal(platform.statusFields!().pending_attachment_batches,1)
  assert.equal(platform.statusFields!().inactive_attachment_batches,1)
  const online = () => registerRuntimeTarget({name:'main',runtime:'codex',async deliver(){}})
  online()
  t.after(()=>unregisterRuntimeTarget('main'))
  const messages:string[] = []
  const download = platform.fetchAttachment
  let originals = 0
  let disconnect = true
  t.mock.method(platform,'fetchAttachment',async ref=>{
    const path = await download(ref)
    if (path) originals++
    if (disconnect) {
      unregisterRuntimeTarget('main')
      disconnect = false
    }
    return path
  })
  let timer:ReturnType<typeof setInterval>
  const interval = globalThis.setInterval
  t.mock.method(globalThis,'setInterval',(fn,ms)=>timer=interval(fn,ms))
  t.after(()=>clearInterval(timer))
  platform.startInbound(async (_targets,_content,meta) => {
    messages.push(String(meta.message_id))
    if (messages.length === 1) unregisterRuntimeTarget('main')
  })
  for (let i=0;i<100 && !platform.statusFields!().last_poll_at;i++) await wait(40)
  assert.equal(disconnect,false)
  assert.deepEqual(messages,[])
  assert.equal(platform.statusFields!().pending_attachment_batches,1)
  assert.deepEqual(JSON.parse(readFileSync(state,'utf8')).pending_image_batches.chat,carried)
  online()
  for (let i=0; i<125 && !messages.length;i++) await wait(40)
  assert.deepEqual(messages,['i1,i2'])
  assert.equal(platform.statusFields!().pending_attachment_batches,0)
  assert.deepEqual(JSON.parse(readFileSync(state,'utf8')).pending_image_batches,{removed:carried})
  online()
  for (let i=0;i<125 && messages.length<2;i++) await wait(40)
  assert.deepEqual(messages,['i1,i2','next'])
  assert.equal(originals,4)

  // Simulate a failed atomic rename, not a transport error. A failed commit
  // must not advance the in-memory watermark, routing choice or dedup ring.
  const before = readFileSync(state,'utf8')
  renameSync(state,state+'.saved')
  mkdirSync(state)
  const later = {...next,message_id:'retry',create_time:'2031-01-01 10:01',content:'to another: test'}
  writeFileSync(join(dir,'chat.json'),JSON.stringify({ok:true,data:{messages:[later]}}))
  for (let i=0;i<125 && !platform.statusFields!().poll_errors_total;i++) await wait(40)
  assert.equal(platform.statusFields!().poll_errors_total,1)
  assert.equal(platform.statusFields!().inbound_health,'degraded')
  assert.deepEqual(platform.statusFields!().lark_poll_issues,['storage'])
  assert.deepEqual(messages,['i1,i2','next'])
  assert.deepEqual(platform.statusFields!().watermarks,JSON.parse(before).last_seen_msg_time)
  assert.equal(readdirSync(dir).some(name=>name.startsWith('state.json.tmp-')),false)
  rmdirSync(state)
  renameSync(state+'.saved',state)
  for (let i=0;i<125 && messages.length<3;i++) await wait(40)
  assert.deepEqual(messages,['i1,i2','next','retry'])
  assert.equal(platform.statusFields!().inbound_health,'healthy')
  assert.equal(JSON.parse(readFileSync(state,'utf8')).last_target_by_chat.chat,'another')
  assert.equal(statSync(state).mode & 0o777,0o600)
  writeFileSync(join(dir,'chat.json'), JSON.stringify({ok:true,data:{messages:[
    {...later,message_id:''},{...later,message_id:'valid'},
  ]}}))
  for (let i=0;i<125 && messages.length<4;i++) await wait(40)
  assert.deepEqual(messages,['i1,i2','next','retry','valid'])
  assert.deepEqual(platform.statusFields!().lark_poll_issues,['invalid_response'])
  clearInterval(timer)
  const previous=readFileSync(state,'utf8')
  writeFileSync(join(dir,'secrets.yaml'),JSON.stringify({
    channels:{lark:{self_open_id:'changed-owner',groups:{chat:{name:'group'}}}},
  }))
  assert.throws(initLark,/Lark state/)
  assert.equal(readFileSync(state,'utf8'),previous)
  for (const bad of ['{','null','{"last_seen_msg_time":{"chat":"invalid"}}','{"pending_image_batches":{"chat":[null]}}']) {
    writeFileSync(state,bad)
    assert.throws(initLark,/Lark state/)
    assert.equal(readFileSync(state,'utf8'),bad)
  }
})
