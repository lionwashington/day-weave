// Production bundles with synthetic platform endpoints in independent homes.
// temporary bundles only. Never install, switch accounts or talk to real bots.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createRequire} from 'node:module'
import {mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, writeFileSync,
  symlinkSync, linkSync, chmodSync, unlinkSync} from 'node:fs'
import {join, dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:net'
import {setTimeout as delay} from 'node:timers/promises'
import {startMockTelegram} from '../../channels/telegram/tests/harness.ts'
import {startMockWebhook,ownerMsg} from '../../channels/lark/tests/harness.ts'
import {credential,paths,localFetch,address} from '../../shared/ops/local-auth.mjs'
import {request} from 'node:http'
const {stringify}=createRequire(new URL('../../shared/cli/package.json',import.meta.url))('yaml')

const repo = fileURLToPath(new URL('../../',import.meta.url))
const dep=createRequire(join(repo,'channels/core/package.json'))
const {StdioClientTransport}=dep('@modelcontextprotocol/sdk/client/stdio.js')
const {Client}=dep('@modelcontextprotocol/sdk/client/index.js')
const {StreamableHTTPClientTransport}=dep('@modelcontextprotocol/sdk/client/streamableHttp.js')
const {build}=createRequire(join(repo,'shared/cli/package.json'))('esbuild')
const host='127.0.0.1'
const temporary=()=>mkdtempSync(join(realpathSync(tmpdir()),'ka-local-'))

async function bundle(root,kind,linked=false){
  const kb=kind==='kb'
  const outfile=join(root,kind+'.mjs')
  const dir=join(repo,'channels',kind)
  await build({bundle:true,platform:'node',format:'esm',logLevel:'error',outfile,
    banner:{js:'import {createRequire} from "node:module";const require=createRequire(import.meta.url);'},
    external:['@lancedb/lancedb','fastembed','onnxruntime-node'],
    ...(linked ? {alias:{baileys:join(repo,'labs/local-instance-auth/fake-baileys.mjs')},
        stdin:{resolveDir:dir,contents:`
          import {options} from './whatsapp-platform.ts'
          import {driver} from './linked-driver.ts'
          if (process.argv[2]==='pair') {
            let scans=0
            await options(driver).platform.login(async () => {scans++})
            if(scans!==1) throw Error()
          } else await import('./entry.ts')`}} :
      kind==='whatsapp' ? {entryPoints:[join(dir,'entry.ts')]} :
      kb ? {entryPoints:[join(repo,'kb/mcp-server/src/daemon.ts')]} :
      {stdin:{resolveDir:dir,contents:"import {platform,init} from './"+kind+"-platform.ts';"+
        "import {runChannelDaemon} from '../core/src/daemon.ts';runChannelDaemon({platform,...init()})"}}),
  })
}

async function reserve(port=0){
  const s=createServer()
  s.listen(port,host)
  await once(s,'listening')
  return s
}
async function wait(check,label) {
  for(let i=0;i<160;i++){
    if(await check())return
    await delay(75)
  }
  assert.fail(label)
}
function put(path,value){
  mkdirSync(dirname(path),{recursive:true,mode:0o700})
  writeFileSync(path,typeof value==='string'?value:JSON.stringify(value),{mode:0o600})
}
function config(home,kind,ports,bot,owner){
  const cfg=join(home,'config'), data=join(home,'data'), state=join(home,'state')
  const adapter=kind==='whatsapp'?{transport:'agent'}:kind==='telegram'?{poll_timeout:1}:
    {lark_cli_bin:join(repo,'channels/lark/tests/fake-lark-cli.sh'),poll_interval_seconds:1}
  const settings={channel_kind:kind,state_dir:state,
    channels:{[kind]:{...adapter,port:ports.channel}},
    kb:{path:join(home,'memory'),capture:{mates:['main']},distill:{runtime:'codex',source:'turns'},
      retrieval:{mode:'fts5',daemon:{port:ports.kb}}}}
  const secret=kind==='whatsapp'?{token:'synthetic'}:kind==='telegram'?{token:'test-token',owner_chat_id:owner}:
    {self_open_id:'ou_test_self',groups:{room:{name:'fixture',webhook_url:bot.url}}}
  put(join(cfg,'config.yaml'),stringify(settings))
  put(join(cfg,'secrets.yaml'),{channels:{[kind]:secret}})
  for(const dir of [data,state])mkdirSync(dir,{mode:0o700})
  const root=dirname(home)
  for (const part of ['shared','workshop','cron']) symlinkSync(join(repo,part),join(home,part),'dir')
  for (const part of ['channels','kb']) {
    mkdirSync(join(home,part),{recursive:true})
    symlinkSync(join(repo,part,'ops'),join(home,part,'ops'),'dir')
  }
  const dir=join(home,'channels',kind+'-daemon')
  mkdirSync(dir,{recursive:true})
  symlinkSync(join(root,kind+'.mjs'),join(dir,'daemon.mjs'))
  for(const script of ['daemon.sh','start.sh','stop.sh','status.sh','daemon-process.sh']){
    if(script!=='daemon-process.sh')put(join(dir,script),readFileSync(join(repo,'channels',kind,script),'utf8'))
    put(join(home,'kb/mcp/kb',script),readFileSync(join(repo,'kb/ops/kb-retrieval',script),'utf8'))
  }
  mkdirSync(join(home,'kb/mcp/kb/dist'))
  symlinkSync(join(root,'kb.mjs'),join(home,'kb/mcp/kb/dist/daemon.mjs'))
  return {cfg, home, ports, data, bot, owner,kind,env:{
    PATH:(kind==='lark'?join(repo,'channels/lark/tests/mock-bin')+':':'')+process.env.PATH,
    KA_HOME:home, HOME:home, KA_CONFIG_DIR:cfg,KA_STATE_DIR:state,KA_DAEMON_DATA_DIR:data,
    TELEGRAM_API_ROOT:bot.url,LARK_MOCK_DIR:data}}
}

const base=(a,svc)=>'http://'+host+':'+a.ports[svc]
const headers=a=>({authorization:credential(paths(a.env))})
function auth(x,args,ok=true){
  const r=spawnSync(join(x.home,'shared/bin/ka'),['auth',...args.split(' ')],{env:x.env,cwd:x.home,encoding:'utf8'})
  assert.equal(r.status,ok?0:1, 'auth '+args+': '+r.stderr)
  assert.ok(!/Bearer|[0-9a-f]{64}/.test(r.stdout+r.stderr))
  if(ok)return JSON.parse(r.stdout)
}
function raw(x,svc,path,init={}){
  return new Promise((ok,no)=>{
    // Match localFetch: a previous probe may have left a closed socket in
    // the global agent during a synchronous CLI invocation.
    const r=request({socketPath:address(paths(x.env),svc),path,method:init.method,agent:false,
      headers:{host:'localhost',...init.headers},signal:AbortSignal.timeout(2500)},res=>{
      let body=''
      res.on('data',chunk=>body+=chunk)
      res.on('end',()=>ok({status:res.statusCode,text:()=>body}))
    })
    r.on('error',no);r.end(init.body)
  })
}
async function run(root,a,svc,t){
  const kb=svc==='kb'
  const child=spawn(process.execPath,[
    ...(!kb && a.kind==='whatsapp'?['--import',join(repo,'labs/local-instance-auth/fake-agent.mjs')]:[]),
    join(root,(kb?'kb':a.kind)+'.mjs'),
    ...(kb?[join(a.cfg,'config.yaml')]:[])],{cwd:a.home,env:a.env,stdio:['ignore','pipe','pipe','ipc']})
  const done=once(child,'exit')
  let out=''
  for(const s of [child.stdout,child.stderr])s.on('data',b=>{out+=b.toString()})
  const stop=async()=>{
    if(child.exitCode===null && !child.signalCode)child.kill('SIGTERM')
    const timeout=setTimeout(()=>child.kill('SIGKILL'),3000)
    try {await done} finally {clearTimeout(timeout)}
    assert.ok(!out.includes(headers(a).authorization.slice(7)),'key exposed in logs')
    if(a.kind==='whatsapp')assert.doesNotMatch(out,/secret-canary|user:101|Bearer synthetic/)
  }
  t.after(stop)
  await wait(async()=>{
    if(child.exitCode!==null)throw Error('sandbox '+svc+' exited before ready: '+child.exitCode)
    try{
      const r=await localFetch(svc,base(a,svc)+'/api/status',{},paths(a.env))
      if(!r.ok)return false
      const data=await r.json()
      return data.pid===child.pid && (!kb || data.ready)
    }catch{return false}
  },'waiting for '+svc)
  return Object.assign(stop,{child})
}

async function unixRequest(x,path,auth=x,post,session){
  const cmd=['--disable','--noproxy','*','--max-time','3','-sf',
    '--unix-socket',address(paths(x.env),x.role),'-H','@'+join(auth.cfg,'local-auth/key'),
    ...(session?['-H','@'+session]:[]),
    ...(post?['-i','-H','Content-Type: application/json','-H','Accept: application/json, text/event-stream',
      '--data-binary','@-']:[]),'http://localhost'+path]
  // Keep the mock bot's event loop available while handling a reply.
  const child=spawn('curl',cmd,{env:x.env,stdio:['pipe','pipe','ignore']})
  let stdout=''
  child.stdout.on('data',b=>{stdout+=b.toString()})
  const done=once(child,'close')
  child.stdin.on('error',()=>{})
  child.stdin.end(post?JSON.stringify(post):undefined)
  return {status:(await done)[0],stdout}
}

async function client(a,svc,lab){
  const url=new URL(base(a,svc)+'/mcp'+(svc==='channel'?'?name=main':''))
  const transport=new StreamableHTTPClientTransport(url,{fetch:(u,i)=>localFetch(svc,u,i,paths(a.env)),requestInit:{redirect:'error'}})
  const cli=new Client({name:'lab',version:'1'},{capabilities:{}})
  const inbox=[]
  cli.fallbackNotificationHandler=m=>{if(m.method==='notifications/claude/channel')inbox.push(m.params)}
  lab.after(()=>cli.close())
  await cli.connect(transport)
  return {inbox,session:transport.sessionId,close:()=>cli.close(),call:async(name,args={})=>{
    const r=await cli.callTool({name,arguments:args})
    assert.ok(!r.isError,name+' rejected')
    return r.content[0].text
  }}
}

// Split the Agent API scenarios so no fixture needs to exceed its real rolling
// budget of 12 outbound calls/min. The linked transports exercise both together.
for(const scenario of ['agent','agent-fanout','baileys','self'])test('WhatsApp '+scenario+' → authenticated Channel → Codex mates → contact', {timeout:60000},async t=>{
  const mode=scenario==='agent-fanout'?'agent':scenario
  const {WebSocketServer}=createRequire(join(repo,'shared/cli/package.json'))('ws')
  const {createServer}=await import('node:http')
  const {createInterface}=await import('node:readline')
  const root=temporary()
  const cleanup=[()=>rmSync(root,{recursive:true,force:true})],lab={after:f=>cleanup.unshift(f)}
  t.after(async()=>{for(const f of cleanup)await f()})
  await bundle(root,'kb')
  const self=mode==='self'
  await bundle(root,'whatsapp',mode!=='agent')
  const a=config(join(root,'wa'),'whatsapp',{channel:9875,kb:7705},{},'101')
  if(mode!=='agent'){
    a.env.CODEX_HOME=join(root,'codex-fixture')
    if(self)a.env.FIXTURE_SELF='1'
    put(join(a.cfg,'config.yaml'),self?stringify({channel_kind:'whatsapp',channels:{whatsapp:{self_chat:true}}}):'channel_kind: whatsapp\n')
    put(join(a.cfg,'secrets.yaml'),{channels:{whatsapp:self?{owner_number:'+12025550102'}:
      {owner_number:'+12025550101',service_number:'+12025550102'}}})
    const result=spawnSync(process.execPath,[join(root,'whatsapp.mjs'),'pair'],{env:a.env,encoding:'utf8'})
    assert.equal(result.status,0,result.stderr)
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-only|1202555/)
  }
  auth(a,'enable --drained --execute')
  const servers=[]
  cleanup.unshift(async()=>{for(const s of servers)await s.close()})
  const {child}=await run(root,a,'channel',lab)
  const replies=[]
  const previews=[], originals=[]
  child.on('message',msg=>msg.preview?previews.push(msg):msg.original?originals.push(msg.original):replies.push(msg))
  assert.equal((await raw(a,'channel','/api/status')).status,403)
  const call=(path,body)=>localFetch('channel',base(a,'channel')+path,body?{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),
  }:{},paths(a.env))
  await wait(async()=>{
    const s=await (await call('/api/status')).json()
    assert.doesNotMatch(JSON.stringify(s),/secret-canary/)
    if(mode!=='agent')return s.connection==='connected' && s.paired && s.self_chat===self
    return s.inbound_health==='degraded' && !s.ok && s.last_poll_error==='HTTP 401'
  },'authentication rejection was not visible')
  for(const name of ['main','study']){
    const cwd=join(root,'work'), socketPath=join(paths(a.env).run,'c-'+servers.length+'.sock'),statePath=join(root,name+'.json')
    mkdirSync(cwd,{recursive:true})
    const imagePath=join(root,'codex-fixture','generated_images',name,'sample.png')
    mkdirSync(dirname(imagePath),{recursive:true})
    writeFileSync(imagePath,Buffer.from([137,80,78,71,0,255]),{mode:0o600})
    put(statePath,{threads:{[name]:{id:name,ephemeral:false,path:join(root,name+'.jsonl'),cwd,imagePath}}})
    const server=createServer()
    const ws=new WebSocketServer({server})
    ws.on('connection',socket=>{
      const fake=spawn(process.execPath,[join(repo,'tests/codex-app-server/fake-app-server.mjs')],
        {env:{FAKE_CODEX_STATE:statePath},stdio:['pipe','pipe','ignore']})
      socket.on('message',m=>fake.stdin.write(m+'\n'))
      createInterface({input:fake.stdout}).on('line',l=>socket.send(l))
      socket.on('close',()=>fake.kill())
      fake.on('exit',()=>socket.close())
    })
    server.listen(socketPath)
    await once(server,'listening')
    servers.push({close:async()=>{ws.close();server.close();await once(server,'close')}})
    const res=await call('/api/runtimes/codex',{name,cwd,endpoint:'unix://'+socketPath,thread_id:name})
    assert.ok(res.ok,await res.text())
  }
  let turns=0,expectedReplies=0,dispatches=0
  const submit=async(message,n=1)=>{
    const first=expectedReplies
    expectedReplies+=n
    child.send({from:'user:101',id:'wamid.'+turns++,timestamp:String(Math.floor(Date.now()/1000)),...message})
    await wait(()=>replies.length>=expectedReplies,'missing WhatsApp reply for input '+turns)
    const batch=replies.slice(first)
    assert.equal(batch.length,n)
    for(const reply of batch)assert.equal(reply.to,'user:101')
    return batch.map(reply=>reply.text.body)
  }
  const send=async(body,match)=>{
    const [text]=await submit({type:'text',text:{body}})
    assert.match(text,match)
  }
  if(scenario!=='agent-fanout'){
    await send('without selection',/no target remembered/)
    await send('to study: lesson',/study.*echo:lesson/s)
    await send('followup',/study.*echo:followup/s)
    await send('to main',/已切换到 main/)
    await send('WA_OK',/main.*echo:WA_OK/s)
    await send('to main no-colon',/main.*echo:no-colon/s)
    const {channel_numbers}=await (await call('/api/status')).json()
    await send('2 '+channel_numbers.study,/已切换到 study/)
    const {createHash}=await import('node:crypto')
    const bytes=Buffer.from([0,17,42,255])
    const [reply]=await submit({type:'document',document:{id:'doc-1',filename:'report.bin',
      sha256:createHash('sha256').update(bytes).digest('base64')}})
    const path=reply.match(/Local attachment path: ([^\n]+)/)?.[1]
    assert.ok(path?.startsWith(join(root,'work','.telegram-attachments','study')+'/'))
    assert.deepEqual(readFileSync(path),bytes)
    await send('to missing',/not found: missing/)
    await send('still missing',/not found: missing/)
    dispatches+=5
    if(mode!=='agent'){
      await send('to main: generate-both',/1 个原件/)
      dispatches++
      assert.deepEqual(originals,[[137,80,78,71,0,255]])
      assert.ok(replies.some(r=>r.edited))
    }
  }
  if(scenario!=='agent'){
    await send('to main',/已切换到 main/)
    for(const targets of ['study,main','all']){
      const batch=await submit({type:'text',text:{body:'to '+targets+': fanout'}},2)
      for(const name of ['study','main']) assert.ok(batch.some(text=>text.includes(name)&&text.includes('echo:fanout')))
    }
    await send('after both',/main.*echo:after both/s)
    dispatches+=4 // two explicit dispatches, one broadcast and one follow-up
  }
  await delay(300)
  assert.equal(replies.length,expectedReplies)
  assert.doesNotMatch(JSON.stringify(replies),/secret-canary|1202555/)
  const status=await (await call('/api/status')).json()
  assert.equal(status.paired,true)
  assert.equal(status.inbound_health,'healthy')
  assert.equal(status.dispatches_total,dispatches)
  if(mode!=='agent'){
    // The dispatcher counts "all" once. Both addressed mates own a stream.
    const starts=previews.filter(p=>!p.edited)
    assert.equal(starts.length,dispatches+1)
    assert.equal(starts.length,status.replies_total)
    assert.equal(status.files_accepted_total,1)
  }
  if(self){
    assert.equal(status.self_inbound.accepted,turns)
    assert.equal(status.self_inbound.append_ignored,turns)
    assert.equal(status.self_inbound.duplicate,turns)
    assert.equal(status.self_inbound.identity_rejected,3*turns)
    assert.equal(status.self_inbound.echo_ignored,turns+replies.length+previews.length+originals.length)
    assert.equal(status.self_inbound.lid_ready,true)
    assert.doesNotMatch(JSON.stringify(status),/secret-canary|1202555|@lid/)
    // Full owner → Baileys → Channel → host → broker → tools-only reply
    // and back. No simulated local approval or direct file staging.
    const cwd=join(root,'work'),fixture=join(root,'profile'),cli=join(root,'peer')
    put(join(fixture,'.plan-attested'),{class:'Pro',source:'official CLI statusLine.plan_tier'})
    put(join(fixture,'.gemini/antigravity-cli/settings.json'),{useG1Credits:false})
    put(join(a.cfg,'antigravity-tools/artist.json'),{version:1,permissions:'codex',
      daily:['todo_plan'],sources:[{type:'http',url:base(a,'channel')+'/mcp?name=artist&mode=tools',
        read:['list_channels'],confirm:['reply']}]})
    put(join(cwd,'memory/topics/todo.md'),'## 当前执行看板\n\n## 历史状态参考\n')
    put(join(cwd,'report.pdf'),'synthetic-original')
    put(join(cwd,'finish-turn'),'go')
    put(cli,'#!/bin/sh\nexec "'+process.execPath+'" "'+join(repo,'labs/antigravity-acp/test/fake-acp.mjs')+'" overlap "$@"\n')
    chmodSync(cli,0o700)
    const agy=spawn(process.execPath,[join(repo,'workshop/ops/runtimes/antigravity/host.mjs'),'artist',cwd,'--model','gemini-b'],
      {cwd,env:{...a.env,KA_AGY_BIN:cli,KA_AGY_PROFILE:fixture,KA_CHANNEL_PORT:String(a.ports.channel)},stdio:['pipe','pipe','pipe']})
    const end=once(agy,'exit')
    let approval=false
    agy.stdout.on('data',b=>{if(b.toString().includes('Permission:'))approval=true})
    agy.stderr.resume()
    cleanup.unshift(async()=>{agy.kill();const hard=setTimeout(()=>agy.kill('SIGKILL'),3000);try{await end}finally{clearTimeout(hard)}})
    await wait(async()=> (await (await call('/api/status')).json()).runtime_targets.some(t=>t.name==='artist'&&t.alive),'ACP registration')
    await send('to artist: RETURN_FIXTURE INLINE_OUTPUT',/first:gemini-b/)
    assert.equal(approval,false)
    assert.equal(originals.length,3)
    assert.deepEqual(originals[1],[...Buffer.from('synthetic-original')])
    assert.equal(Buffer.from(originals[2]).subarray(0,8).toString('hex'),'89504e470d0a1a0a')
    await wait(async()=> (await (await call('/api/status')).json()).files_accepted_total===3,'originals not acknowledged')
    const prior=await (await call('/api/status')).json()
    await send('to artist: RETURN_FIXTURE INLINE_OUTPUT CANCEL_AFTER_STAGE',/模型未完成答复/)
    assert.equal(originals.length,3,'interrupted turn published a file or image')
    await wait(async()=> (await (await call('/api/status')).json()).replies_failed_total===prior.replies_failed_total+1,'missing interrupted outcome')
    await send('to artist: next',/first:gemini-b/)
    assert.equal(originals.length,3,'staged file leaked into next turn')
  }else assert.equal(status.self_inbound,undefined)
  assert.doesNotMatch(JSON.stringify(status),/user:101|synthetic|wamid\./)
})

test('SIGPIPE is not a shutdown request', {skip:process.platform==='win32',timeout:60000},async t=>{
  const root=temporary()
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  symlinkSync(join(repo,'kb/core/node_modules'),join(root,'node_modules'),'dir')
  for(const kind of ['telegram','lark','kb'])await bundle(root,kind)
  for(const kind of ['telegram','lark','kb'])await t.test(kind,async sub=>{
    const kb=kind==='kb', svc=kb?'kb':'channel'
    const bot=await (kind==='lark'?startMockWebhook():startMockTelegram())
    const cleanup=[()=>bot.close()],lab={after:f=>cleanup.unshift(f)}
    sub.after(async()=>{for(const f of cleanup)await f()})
    const x=config(join(root,kind),kb?'telegram':kind,{channel:9877,kb:7705},bot,'101')
    put(join(x.home,'memory/topics/sample.md'),'# Sample\n\nPlumfruit\n')
    auth(x,'enable --drained --execute')
    const {child}=await run(root,x,svc,lab)
    const consumer=await client(x,svc,lab)
    for(let n=0;n<2;n++){
      assert.ok(child.kill('SIGPIPE'))
      await delay(100)
      assert.equal(child.exitCode,null)
      const res=await raw(x,svc,'/api/status',{headers:headers(x)})
      assert.equal(res.status,200)
      assert.equal(JSON.parse(res.text()).pid,child.pid)
      const result=kb?await consumer.call('kb_read_topic',{topic:'sample'}):await consumer.call('list_channels')
      assert.ok(result.includes(kb?'Plumfruit':'main'))
    }
  })
})

test('separate homes, same mate names, authenticated production handlers', {timeout:180000},async t=>{
  const root=temporary(),cleanup=[],lab={after:f=>cleanup.unshift(f)}
  t.after(async()=>{
    const errors=[]
    for(const f of cleanup)try{await f()}catch(err){errors.push(err)}
    rmSync(root,{recursive:true,force:true})
    if(errors.length)throw new AggregateError(errors)
  })
  symlinkSync(join(repo,'kb/core/node_modules'),join(root,'node_modules'),'dir')
  for(const kind of ['telegram','lark','kb'])await bundle(root,kind)
  const sockets=[]
  lab.after(()=>{for(const s of sockets)if(s.listening)s.close()})
  for(let i=0;i<6;i++)sockets.push(await reserve())
  const instances=[]
  for(const [i,kind] of ['telegram','telegram','lark'].entries()){
    const bot=await (kind==='telegram'?startMockTelegram():startMockWebhook())
    lab.after(()=>bot.close())
    const ports={channel:sockets[i*2].address().port,kb:sockets[i*2+1].address().port}
    const a=config(join(root,'u'+i),kind,ports,bot,String(101+i))
    a.word=['saffronfruit','coralfruit','olivefruit'][i]
    put(join(a.home,'memory/topics/shared.md'),'# Shared name\n\n'+a.word+'\n')
    assert.equal(auth(a,'status').mode,'legacy')
    assert.equal(auth(a,'enable').mode,'preview')
    assert.equal(auth(a,'status').mode,'legacy')
    auth(a,'enable --execute',false)
    auth(a,'enable --drained --execute')
    assert.equal(auth(a,'enable --execute').changed,false)
    instances.push(a)
  }
  const [a,b,l]=instances
  await t.test('mixed component scripts are refused, including Lark and KB supervision',()=>{
    for(const rel of ['channels/lark-daemon/stop.sh','kb/mcp/kb/daemon-process.sh','kb/mcp/kb/start.sh']){
      const path=join(l.home,rel),saved=readFileSync(path,'utf8')
      try{
        put(path,'# incompatible')
        auth(l,'doctor',false)
        auth(l,'rotate --execute',false)
      }finally{put(path,saved)}
      assert.equal(auth(l,'doctor').ok,true)
    }
  })
  await t.test('drain guard finds a live legacy KB with a separate YAML state_dir',async()=>{
    const portSocket=await reserve(),port=portSocket.address().port
    await new Promise(resolve=>portSocket.close(resolve))
    const x=config(join(root,'old-kb'),'telegram',{...a.ports,kb:port},a.bot,'101')
    const alt=join(x.home,'old-state'),file=join(x.cfg,'config.yaml')
    mkdirSync(alt,{mode:0o700})
    put(file,readFileSync(file,'utf8').replace('state_dir: '+x.env.KA_STATE_DIR,'state_dir: '+alt))
    put(join(x.home,'memory/topics/sample.md'),'# Separate state\n')
    const oldEnv={...x.env}
    delete oldEnv.KA_STATE_DIR
    const child=spawn(process.execPath,[join(root,'kb.mjs'),file],{cwd:x.home,env:oldEnv,stdio:'ignore'})
    const exited=once(child,'exit')
    try{
      await wait(async()=>{
        try{return (await (await fetch(base(x,'kb')+'/api/status')).json()).pid===child.pid}catch{return false}
      },'legacy KB')
      assert.equal(readFileSync(join(alt,'kb-retrieval.pid'),'utf8'),String(child.pid))
      auth(x,'enable --drained --execute',false)
      assert.equal(auth(x,'status').mode,'legacy')
    }finally{
      child.kill('SIGTERM')
      await exited
    }
    auth(x,'enable --drained --execute')
    const stop=await run(root,x,'kb',lab)
    const data=await(await localFetch('kb',base(x,'kb')+'/api/status',{},paths(x.env))).json()
    assert.equal(data.local_transport,'ka-local-v1')
    const oldPort=await reserve(port)
    await new Promise(resolve=>oldPort.close(resolve))
    assert.equal(readFileSync(join(x.env.KA_STATE_DIR,'kb-retrieval.pid'),'utf8'),String(data.pid))
    await stop()
  })
  await t.test('missing key, unsafe mode, hard link, symlink and recovery; no silent downgrade',()=>{
    const key=join(a.cfg,'local-auth/key'),p=paths(a.env)
    const old=credential(p)
    chmodSync(key,0o644)
    assert.throws(()=>credential(p))
    auth(a,'rotate --execute',false)
    chmodSync(key,0o600)
    linkSync(key,key+'.old')
    auth(a,'status',false)
    unlinkSync(key)
    symlinkSync('key.old',key)
    auth(a,'enable --drained --execute',false)
    auth(a,'recover --drained --execute',false)
    unlinkSync(key)
    auth(a,'status',false)
    auth(a,'recover --execute',false)
    auth(a,'recover --drained --execute')
    assert.ok(credential(p)!==old)
    unlinkSync(key+'.old')
    assert.equal(auth(a,'status').mode,'private')
  })
  await t.test('preflight rejects an occupied port before starting a second consumer',async()=>{
    await assert.rejects(reserve(a.ports.channel),{code:'EADDRINUSE'})
    assert.ok(headers(a).authorization!==headers(b).authorization)
  })
  for(const s of sockets)s.on('connection',peer=>peer.destroy())
  await t.test('private sockets: no TCP fallback on disconnect or reconnect, even with ports occupied',async()=>{
    for(const svc of ['channel','kb']){
      const bot=await startMockTelegram()
      lab.after(()=>bot.close())
      const x=config(join(root,'unix-'+svc),'telegram',a.ports,bot,'109')
      put(join(x.home,'memory/topics/sample.md'),'# Sample\n\nPlumfruit\n')
      x.role=svc
      auth(x,'enable --drained --execute')
      const path=svc==='channel'?'/mcp?name=main':'/mcp'
      const start={jsonrpc:'2.0',method:'initialize',id:1,params:{protocolVersion:'2025-03-26',
        clientInfo:{name:'lab',version:'1'},capabilities:{}}}
      let connections=0
      const tcp=sockets[svc==='channel'?0:1]
      tcp.on('connection',()=>connections++)
      assert.notEqual((await unixRequest(x,path,x,start)).status,0)
      const stop=await run(root,x,svc,lab)
      assert.equal((await unixRequest(x,path,b,start)).status,22)
      const init=await unixRequest(x,path,x,start)
      assert.equal(init.status,0)
      assert.ok(init.stdout.includes('serverInfo'))
      const id=init.stdout.match(/^mcp-session-id: ([\w-]+)\r?$/im)?.[1]
      assert.ok(id)
      const session=join(x.home,'state','session')
      put(session,'Mcp-Session-Id: '+id+'\n')
      const ready=await unixRequest(x,path,x,{jsonrpc:'2.0',method:'notifications/initialized'},session)
      assert.equal(ready.status,0)
      const params=svc==='kb'?{name:'kb_read_topic',arguments:{topic:'sample'}}:
        {name:'reply',arguments:{chat_id:x.owner,text:'socket-reply'}}
      const msg={jsonrpc:'2.0',method:'tools/call',id:2,params}
      assert.equal((await unixRequest(x,path,b,msg,session)).status,22)
      const result=await unixRequest(x,path,x,msg,session)
      assert.equal(result.status,0)
      if(svc==='kb')assert.ok(result.stdout.includes('Plumfruit'))
      else assert.equal(bot.sent().filter(m=>m.text.includes('socket-reply')).length,1)
      await stop()
      assert.notEqual((await unixRequest(x,path,x,start)).status,0)
      const stopAgain=await run(root,x,svc,lab)
      assert.ok((await unixRequest(x,path,x,start)).stdout.includes('serverInfo'))
      await stopAgain()
      assert.equal(connections,0)
    }
  })
  await Promise.all(sockets.map(s=>new Promise(resolve=>s.close(resolve))))
  for(const x of instances){
    x.stop=await run(root,x,'channel',lab)
    x.main=await client(x,'channel',lab)
    if(x.kind==='telegram'){
      x.stopKB=await run(root,x,'kb',lab)
      x.reader=await client(x,'kb',lab)
    }
  }
  await t.test('a second start cannot steal the listener or replace the owner PID',async()=>{
    for(const svc of ['channel','kb']){
      const kb=svc==='kb'
      const id=kb?join(a.env.KA_STATE_DIR,'kb-retrieval.pid'):join(a.data,'daemon.pid')
      const before=readFileSync(id,'utf8')
      const args=[join(root,(kb?'kb':a.kind)+'.mjs'),...(kb?[join(a.cfg,'config.yaml')]:[])]
      const second=spawnSync(process.execPath,args,{env:a.env,cwd:a.home,timeout:10000,encoding:'utf8'})
      assert.equal(second.status,1)
      assert.equal(readFileSync(id,'utf8'),before)
      const r=await raw(a,svc,'/api/status',{headers:headers(a)})
      assert.equal(r.status,200)
      assert.equal(JSON.parse(r.text()).pid,Number(before))
    }
  })
  await t.test('running services fail closed with broken key; no TCP or secret-bearing curl override',async()=>{
    const key=join(a.cfg,'local-auth/key'),saved=readFileSync(key),old=headers(a)
    try {
      writeFileSync(key,'invalid')
      for(const svc of ['channel','kb']){
        assert.equal((await raw(a,svc,'/api/status',{headers:old})).status,403)
        await assert.rejects(localFetch(svc,base(a,svc)+'/api/status',{},paths(a.env)))
      }
    } finally { writeFileSync(key,saved) }
    const cmd=spawnSync('python3',['-IB',join(repo,'shared/ops/local_http.py'),'channel','-L',
      base(a,'channel')+'/api/status'],{env:a.env,encoding:'utf8'})
    assert.equal(cmd.status,1)
    assert.ok(!(cmd.stderr+cmd.stdout).includes(old.authorization))
  })
  await t.test('two Telegram bots and a Lark group round trip to their own main',async()=>{
    for(const x of [a,b]){
      const id=Number(x.owner)
      x.bot.push({update_id:1,message:{message_id:1,chat:{id,type:'private'},from:{id},text:'to main: '+x.word}})
    }
    put(join(l.data,'room.json'),{ok:true,data:{messages:[ownerMsg({mid:'one',text:'to main: '+l.word,createTime:'2031-02-01 00:01'})]}})
    for(const x of instances){
      await wait(()=>x.main.inbox.length,'missing inbound '+x.kind)
      assert.deepEqual(x.main.inbox.map(m=>m.content),[x.word])
      await x.main.call('reply',{chat_id:x.main.inbox[0].meta.chat_id,text:'ack-'+x.word})
      await wait(()=>x.bot.sent().some(m=>m.text.includes('ack-'+x.word)),'origin reply')
      assert.ok(!x.bot.sent().some(m=>instances.some(y=>x!==y&&m.text.includes(y.word))))
    }
  })
  await t.test('independent FTS5 with identical topic ids',async()=>{
    for(const [x,y] of [[a,b],[b,a]]){
      const topic=await x.reader.call('kb_read_topic',{topic:'shared'})
      assert.ok(topic.includes(x.word)&&!topic.includes(y.word))
      for(const query of [x.word,y.word]){
        const hits=await x.reader.call('kb_search',{query,max_results:1})
        assert.equal(hits.includes('shared'),query===x.word)
      }
    }
  })
  await t.test('all APIs reject missing and foreign keys before parsing payloads or accessing sessions',async()=>{
    for(const [x,y] of [[a,b],[b,a],[l,a]])for(const svc of x===l?['channel']:['channel','kb']){
      const api=base(x,svc)
      const routes=['/mcp','/api/status','/api/shutdown',...(svc==='kb'?
        ['/api/search','/api/reindex','/api/optimize']:
        ['/api/send','/api/runtimes/codex','/api/runtimes/antigravity/main',
          '/api/runtimes/active/main/session-switch','/api/runtimes/active/main/deliver'])]
      for(const path of routes)for(const auth of [{},headers(y),{...headers(x),origin:'https://example.invalid'}]){
        const get=path==='/api/status'
        const r=await raw(x,svc,path,{method:get?'GET':'POST',headers:{...auth,'content-type':'application/json'},
          body:get?undefined:'{invalid',redirect:'error',signal:AbortSignal.timeout(2000)})
        assert.equal(r.status,403)
        assert.equal(await r.text(),'')
      }
      const stale=await raw(x,svc,'/mcp',{headers:{...headers(y),
        'mcp-session-id':(svc==='channel'?x.main:x.reader).session,accept:'text/event-stream'},
        signal:AbortSignal.timeout(2000)})
      assert.equal(stale.status,403)
      await stale.text()
      const cmd=['--disable','--noproxy','*','--unix-socket',address(paths(x.env),svc),'-sf','-H','@'+join(x.cfg,'local-auth/key'),'http://localhost/api/status']
      assert.ok(!cmd.join(' ').includes(headers(x).authorization.slice(7)))
      const ok=spawnSync('curl',cmd,{encoding:'utf8',env:x.env})
      assert.equal(ok.status,0)
      assert.ok(JSON.parse(ok.stdout).pid>0)
    }
  })
  await t.test('real Codex accepts overlays on old URLs; Claude config and stdio tool calls use private sockets',async()=>{
    const file=join(a.home,'codex/config.toml')
    const template=readFileSync(join(repo,'labs/local-instance-auth/config-sample.toml'),'utf8')
    put(file,template)
    const env={...a.env,CODEX_HOME:dirname(file)}
    const helper=join(repo,'shared/ops/local-client.mjs')
    function output(cmd,args){
      const r=spawnSync(cmd,args,{env,cwd:a.home,timeout:20000,encoding:'utf8'})
      assert.equal(r.status,0,cmd+' failed')
      assert.ok(!r.stdout.includes(headers(a).authorization.slice(7)))
      return r.stdout.trim()
    }
    const cc=JSON.parse(readFileSync(output(process.execPath,[helper,'cc','telegram','main']),'utf8'))
    const lines=output(process.execPath,[helper,'codex','telegram','main','codex']).split('\n')
    const args=lines.flatMap(line=>['-c',line])
    const servers=JSON.parse(output('codex',[...args,'mcp','list','--json']))
    for(const name of ['telegram-channel','knowledge-assistant']){
      assert.equal(servers.find(s=>s.name===name).enabled,false)
      const scoped=servers.find(s=>s.name==='ka-'+name)
      assert.equal(scoped.transport.type,'stdio')
      if (name==='knowledge-assistant') {
        const policy=JSON.parse(output('codex',[...args,'mcp','get',scoped.name,'--json']))
        assert.deepEqual(policy.disabled_tools,['synthetic_restricted_tool'])
      }
      const d=cc.mcpServers[name]
      assert.equal(d.command,scoped.transport.command)
      const transport=new StdioClientTransport({command:d.command,args:scoped.transport.args,
        env:{...env,...d.env},stderr:'ignore'})
      const cli=new Client({name:'lab',version:'1'},{capabilities:{}})
      try {
        await cli.connect(transport)
        const kb=name==='knowledge-assistant'
        const r=await cli.callTool(kb?{name:'kb_read_topic',arguments:{topic:'shared'}}:
          {name:'list_channels',arguments:{}})
        assert.ok(!r.isError && r.content[0].text.includes(kb?a.word:'main'))
      }finally{await cli.close()}
    }
    assert.ok(template===readFileSync(file,'utf8'))
    const marker=join(a.cfg,'kb-disabled')
    put(marker,'1')
    try {
      const noKB=output(process.execPath,[helper,'codex','telegram','main','codex'])
      assert.ok(noKB.includes('mcp_servers.knowledge-assistant.enabled=false'))
      assert.ok(!noKB.includes('ka-knowledge-assistant'))
    } finally {unlinkSync(marker)}
    put(file,template.replace('[mcp_servers.knowledge-assistant]','[mcp_servers.knowledge-assistant]\nenabled=false'))
    try {
      const disabled=output(process.execPath,[helper,'codex','telegram','main','codex'])
      assert.ok(!disabled.includes('ka-knowledge-assistant'))
    } finally {put(file,template)}
  })
  await t.test('rotate live: unchanged daemon PIDs, existing MCP clients continue; reject old keys',async()=>{
    const old=headers(a), other=headers(b)
    const status=async role=>JSON.parse(await (await raw(a,role,'/api/status',{headers:headers(a)})).text()).pid
    const before=[await status('channel'),await status('kb')]
    assert.equal(auth(a,'rotate').mode,'preview')
    assert.ok(headers(a).authorization===old.authorization)
    auth(a,'rotate --execute')
    assert.ok(headers(a).authorization!==old.authorization)
    assert.ok(headers(b).authorization===other.authorization)
    for(const svc of ['channel','kb']){
      assert.equal((await raw(a,svc,'/api/status',{headers:old})).status,403)
      const cmd=spawnSync('python3',['-IB',join(repo,'shared/ops/local_http.py'),svc,'-sf',base(a,svc)+'/api/status'],{env:a.env,encoding:'utf8'})
      assert.equal(cmd.status,0)
      assert.equal(JSON.parse(cmd.stdout).pid,await status(svc))
    }
    assert.deepEqual([await status('channel'),await status('kb')],before)
    assert.ok((await a.reader.call('kb_read_topic',{topic:'shared'})).includes(a.word))
    assert.ok(await a.main.call('list_channels'))
    auth(a,'recover --drained --execute',false)
  })
  await t.test('Antigravity gateway: channel and KB reads; write still requires confirmation',()=>{
    const r=spawnSync(process.execPath,[join(repo,'labs/local-instance-auth/gateway.mjs'),a.word],
      {env:a.env,cwd:a.home,timeout:15000,encoding:'utf8'})
    assert.equal(r.status,0,r.stderr)
  })
  await t.test('restart one instance without interrupting the other',async()=>{
    const pid=async x=>(await (await localFetch('channel',base(x,'channel')+'/api/status',{},paths(x.env))).json()).pid
    const before=[await pid(a),await pid(b)]
    await a.main.close()
    await a.stop()
    a.stop=await run(root,a,'channel',lab)
    a.main=await client(a,'channel',lab)
    assert.notEqual(await pid(a),before[0])
    assert.equal(await pid(b),before[1])
    for(const x of [a,b]){
      const id=Number(x.owner)
      x.bot.push({update_id:2,message:{message_id:2,chat:{id,type:'private'},from:{id},text:'to main: after-'+x.word}})
    }
    for(const x of [a,b]){
      await wait(()=>x.main.inbox.some(m=>m.content==='after-'+x.word),'missing after restart')
      assert.deepEqual(x.main.inbox.filter(m=>m.content.startsWith('after-')).map(m=>m.content),['after-'+x.word])
    }
  })
  await t.test('idle Claude consumer recovers after long downtime without an outbound request',async()=>{
    const bot=await startMockTelegram()
    lab.after(()=>bot.close())
    const x=config(join(root,'idle'),'telegram',a.ports,bot,'105')
    auth(x,'enable --drained --execute')
    const stop=await run(root,x,'channel',lab)
    const c=new Client({name:'lab',version:'1'},{capabilities:{}}),inbox=[]
    lab.after(()=>c.close())
    c.fallbackNotificationHandler=m=>{if(m.method==='notifications/claude/channel')inbox.push(m.params.content)}
    const args=[join(repo,'shared/cli/dist/local-mcp.mjs'),'channel','main','consumer']
    await c.connect(new StdioClientTransport({command:process.execPath,args,env:x.env,stderr:'ignore'}))
    const push=id=>bot.push({update_id:id,message:{message_id:id,chat:{id:105,type:'private'},
      from:{id:105},text:'to main: sample-'+id}})
    push(1)
    await wait(()=>inbox.length===1,'first notification')
    await stop()
    await delay(11000)
    const again=await run(root,x,'channel',lab)
    push(2)
    await wait(()=>inbox.length===2,'notification after restart (without tools/list)')
    const status=await (await localFetch('channel',base(x,'channel')+'/api/status',{},paths(x.env))).json()
    assert.equal(status.channels_online.main,1)
    await again()
    await run(root,x,'channel',lab)
    push(3)
    await wait(()=>inbox.length>=3,'second recovery')
    await delay(500)
    assert.deepEqual(inbox,['sample-1','sample-2','sample-3'])
    await c.close()
  })
  await t.test('existing stdio clients heal in place across daemon restarts, including concurrent calls',async()=>{
    for(const role of ['kb','channel']){
      const kb=role==='kb'
      const args=[join(repo,'shared/cli/dist/local-mcp.mjs'),role,...(kb?[]:['main','tools'])]
      const open=async()=>{
        const c=new Client({name:'lab',version:'1'},{capabilities:{}})
        lab.after(()=>c.close())
        await c.connect(new StdioClientTransport({command:process.execPath,args,env:a.env,stderr:'ignore'}))
        return c
      }
      const verify=async c=>{
        if(!kb)return assert.ok((await c.listTools({},{timeout:5000})).tools.some(t=>t.name==='list_channels'))
        const r=await c.callTool({name:'kb_read_topic',arguments:{topic:'shared'}},undefined,{timeout:5000})
        assert.ok(!r.isError&&r.content[0].text.includes(a.word))
      }
      const existing=await open()
      await verify(existing)
      let stop=kb?a.stopKB:a.stop
      for(let round=0;round<2;round++){
        await stop()
        stop=await run(root,a,role,lab)
        const other=await open()
        await Promise.all([verify(existing),verify(existing),verify(other)])
        await delay(1200)
        await verify(existing)
        await other.close()
      }
    }
  })
})
