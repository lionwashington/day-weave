import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

test('actual Python operator + authenticated Unix Channel: idle-only, PID scoped and expiring', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()),'guard-'))
  const config = join(root,'config'), state = join(root,'state')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for (const parent of [config,state]) mkdirSync(join(parent,'local-auth'),{recursive:true,mode:0o700})
  writeFileSync(join(config,'local-auth/key'),'Authorization: Bearer '+randomBytes(32).toString('hex')+'\n',{mode:0o600})
  Object.assign(process.env, {KA_HOME:root,KA_CONFIG_DIR:config,KA_STATE_DIR:state})
  const {createHttpApp} = await import('../../channels/core/src/http.ts')
  const {localFetch} = await import('../../shared/ops/local-auth.mjs')
  const {transfers} = await import('../../channels/core/src/transfer.ts')
  const {sendOriginals} = await import('../../channels/core/src/outbound.ts')
  let pending = 1
  let attempts = 0
  const platform = {
    name:'lark', instructions:()=>'', resolveReplyTarget:()=> 'fixture',
    statusFields:()=>({pending_attachment_batches:pending}),
    async send() {
      attempts++
      assert.ok(transfers.count > 0)
      assert.equal((await prepare(process.pid)).status,409)
      if (attempts === 1) throw Error('not for clients')
      return null
    },
  } as any
  const register = async () => {
    assert.equal((await prepare(process.pid)).status,409)
  }
  const app = createHttpApp(platform, {
    register, registerAgy:register,
    registrations:()=>[],sessionSwitch:async (_:string, action:string)=>({action}),
  } as any)
  const server = app.listen(app.locals.privateSocket)
  t.after(()=>server.close())
  await once(server,'listening')
  const prepare = (pid:number) => localFetch('channel','http://localhost/api/prepare-restart',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({pid}),
  })
  const script = [
    'import sys,os,types',
    'from pathlib import Path',
    'sys.path.insert(0,sys.argv[1])',
    'from service_agent import roster',
    'root=Path(os.environ["KA_HOME"])',
    'p=types.SimpleNamespace(root=root,config=root/"config",state=root/"state",kind="lark",port=lambda _:1)',
    'roster(p,int(sys.argv[2]),reserve=True)',
  ].join('\n')
  const operator = () => promisify(execFile)('python3',['-IBc',script,
    fileURLToPath(new URL('../../shared/ops',import.meta.url)),String(process.pid)],{timeout:5000})
  await assert.rejects(operator(),/pending work/)
  assert.equal((await prepare(process.pid)).status,409)
  pending = 0
  assert.equal((await prepare(process.pid+1)).status,409)
  await transfers.track(async()=>{
    assert.equal((await prepare(process.pid)).status,409)
    await assert.rejects(operator(),/pending work/)
  })
  let during = 0
  const sent = await sendOriginals({sendOriginal: async()=>{
    during=(await prepare(process.pid)).status
    return 'accepted'
  }} as any,'fixture',{files:[{name:'fixture',bytes:Buffer.from('example')}],rejected:0})
  assert.equal(sent.accepted,1)
  assert.equal(during,409)
  assert.equal(transfers.count,0)
  const post = (path:string,body:object) => localFetch('channel','http://localhost/api/'+path,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),
  })
  const repair = () => post('send',{channel:'fixture',target:'fixture',text:'test'})
  const registerHost = () => post('runtimes/antigravity/test',{generation:'a'.repeat(36)})
  const registerCodex = () => post('runtimes/codex',{name:'test',endpoint:'unix:///mock',
    cwd:root, thread_id:'fixture'})
  assert.equal((await registerHost()).status,200)
  assert.equal((await registerCodex()).status,200)
  const refused = await repair()
  assert.equal(refused.status,502)
  assert.doesNotMatch(await refused.text(),/not for clients/)
  assert.equal((await repair()).status,200)
  const {createMcpServer} = await import('../../channels/core/src/mcp.ts')
  const sdk = createRequire(new URL('../../channels/core/package.json',import.meta.url))
  const {Client} = sdk('@modelcontextprotocol/sdk/client/index.js')
  const {InMemoryTransport} = sdk('@modelcontextprotocol/sdk/inMemory.js')
  const [left,right] = InMemoryTransport.createLinkedPair()
  const client = new Client({name:'test',version:'1'})
  const mcp = createMcpServer('test',platform)
  await Promise.all([client.connect(left),mcp.connect(right)])
  t.after(async()=>{await client.close();await mcp.close()})
  const call = (name:string,args:object={}) => client.callTool({name,arguments:args})
  const reply = () => call('reply',{chat_id:'fixture',text:'test'})
  assert.equal((await reply()).isError,undefined)
  const {registerRuntimeTarget,unregisterRuntimeTarget} = await import('../../channels/core/src/targets.ts')
  const {addSession,removeSession} = await import('../../channels/core/src/sessions.ts')
  const delegate = (target:string) => call('send_to_channel',{target,text:'work'})
  addSession({name:'offline',id:'offline',server:{notification:async()=>{throw Error('private detail')}}} as any)
  const rejected = await delegate('offline')
  assert.equal(rejected.isError,true)
  assert.doesNotMatch(rejected.content[0].text,/private detail/)
  registerRuntimeTarget({name:'bad',runtime:'codex',isBusy:()=>false,deliver:async()=>{throw Error('refused')}})
  assert.equal((await delegate('bad')).isError,true)
  unregisterRuntimeTarget('bad')
  let finish!:()=>void
  const turn = new Promise<void>(resolve=>{finish=resolve})
  registerRuntimeTarget({name:'other',runtime:'codex',isBusy:()=>false,deliver:()=>turn})
  const partial = await delegate('all')
  assert.equal(partial.isError,true)
  assert.match(partial.content[0].text,/unconfirmed for: offline\./)
  removeSession('offline')
  const queued = await delegate('other')
  assert.match(queued.content[0].text,/completion not confirmed/)
  assert.equal((await prepare(process.pid)).status,409)
  finish()
  await new Promise(resolve=>setImmediate(resolve))
  unregisterRuntimeTarget('other')
  assert.equal(transfers.count,0)
  await operator()
  assert.equal(transfers.paused,true)
  assert.equal((await prepare(process.pid)).status,409)
  assert.equal((await repair()).status,503)
  assert.equal((await registerHost()).status,503)
  assert.equal((await registerCodex()).status,503)
  const session = 'runtimes/active/test/session-switch'
  assert.equal((await post(session,{action:'begin'})).status,503)
  assert.equal((await post(session,{action:'status'})).status,200)
  assert.equal((await call('list_channels')).isError,undefined)
  for (const refusal of [await reply(),await call('send_to_channel',{target:'other',text:'test'}),
    await call('reply',{chat_id:'current',files:['example'],reply_ref:'test'})]) {
    assert.equal(refusal.isError,true)
    assert.match(refusal.content[0].text,/not submitted/)
  }
  assert.equal(attempts,3)
  const later = performance.now()+31000
  t.mock.method(performance,'now',()=>later)
  assert.equal(transfers.paused,false)
  assert.equal((await registerHost()).status,200)
  assert.equal((await registerCodex()).status,200)
  assert.equal((await reply()).isError,undefined)
  assert.equal(attempts,4)
})
