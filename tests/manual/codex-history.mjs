// Local protocol probe only: synthetic rollout, disposable client, loopback model.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppServerClient, CodexMessageTooLarge } from '../../channels/core/src/codex/app-server-client.ts'
import { readBoundTurn } from '../../channels/core/src/codex/turn-reader.ts'

const root = mkdtempSync(join(realpathSync(tmpdir()), 'ka-history-'))
const cwd = join(root, 'work')
const fixture = join(root, 'fixture')
const dir = join(fixture, 'sessions', '2026', '01', '01')
const env = { PATH: process.env.PATH, HOME: cwd, CODEX_HOME: fixture, LANG:'C.UTF-8' }
const large = process.argv.includes('--large')
const count = large ? 26 : 3
const bytes = large ? 4*1024*1024 : 1536
process.env.KA_STATE_DIR = root
process.env.KA_HOME = root
process.env.KA_CONFIG_DIR = join(root,'config')
process.env.KA_CONFIG = join(root,'config','config.yaml')
process.env.CODEX_HOME = fixture
const {CodexChannelTarget} = await import('../../channels/core/src/codex/channel-target.ts')
const {BindingStore} = await import('../../channels/core/src/bindings.ts')
const run = join(root,'local-auth')
const socket = join(run,'c-abc.sock')
const endpoint = 'unix://'+socket
const client = new AppServerClient({endpoint, requestTimeoutMs: 30_000})
const observer = new AppServerClient({endpoint, requestTimeoutMs: 30_000})
let server
let requests = 0
const model = createServer(async (req,res)=>{
  req.resume()
  if (req.method !== 'POST') return res.end('{"data":[]}')
  const id = 'synthetic-'+(++requests)
  if (requests === 3) await sleep(350)
  const item = { id, type:'message', role:'assistant', status:'completed',
    content:[{type:'output_text',text:'answer-new-'+requests}] }
  res.writeHead(200,{'content-type':'text/event-stream'})
  for (const event of [
    {type:'response.created',response:{id,status:'in_progress',output:[]}},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{id,status:'completed',output:[item],
      usage:{input_tokens:1,output_tokens:1,total_tokens:2}}},
  ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  res.end()
})
try {
  model.listen(0,'127.0.0.1')
  await once(model,'listening')
  mkdirSync(run,{mode:0o700})
  mkdirSync(cwd)
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(fixture,'config.toml'), `model="test"
model_provider="fixture"
check_for_update_on_startup=false
[model_providers.fixture]
name="fixture"
base_url="http://127.0.0.1:${model.address().port}/v1"
wire_api="responses"
requires_openai_auth=false
`)
  const threadId = randomUUID()
  const path = join(dir, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`)
  const timestamp = '2026-01-01T00:00:00.000Z'
  const row = (payload,type='event_msg') => appendFileSync(path, JSON.stringify({timestamp,type,payload})+'\n')
  row({id:threadId,timestamp,cwd,originator:'codex_cli_rs',cli_version:'0.180.0',source:'cli',model_provider:'fixture'},'session_meta')
  const ids = []
  for (let i=0;i<count;i++) {
    const turn_id = randomUUID()
    ids.push(turn_id)
    row({type:'task_started',turn_id})
    row({type:'user_message',message:'synthetic',images:[],local_images:[],text_elements:[]})
    row({type:'image_generation_end',call_id:randomUUID(),status:'completed',result:'B'.repeat(bytes),saved_path:join(cwd,i+'.png')})
    row({type:'agent_message',message:'answer-'+i,phase:'final_answer'})
    row({type:'task_complete',turn_id,last_agent_message:'answer-'+i})
  }
  server = spawn('codex',['app-server','--listen',endpoint],{cwd,env,stdio:'ignore',detached:true})
  for(let n=0; n<200 && !existsSync(socket) && server.exitCode===null; n++) await sleep(50)
  assert.ok(existsSync(socket),'isolated test socket missing')
  await client.start()
  await client.initialize()
  const resume = await client.request('thread/resume',{threadId,excludeTurns:true})
  assert.equal(resume.thread.id,threadId)
  assert.deepEqual(resume.thread.turns,[])
  if (large) {
    // Negative control: reproduce the legacy client failure on synthetic data only.
    await assert.rejects(client.request('thread/read',{threadId,includeTurns:true}), CodexMessageTooLarge)
    for(let n=0; n<100 && client.running; n++) await sleep(50)
    assert.equal(client.running,false)
    console.log('PASS: oversized history rejected by the original frame limit')
    await client.reconnect()
    const resumed = await client.request('thread/resume',{threadId,excludeTurns:true})
    assert.deepEqual(resumed.thread.turns,[])
  }
  for (const i of [count-1,count-2]) {
    const result = await readBoundTurn(client,threadId,ids[i],()=>false,Date.now()+30_000)
    assert.equal(result?.turn.id,ids[i])
    assert.equal(result.turn.items.find(x=>x.type==='agentMessage')?.text,'answer-'+i)
    assert.equal(result.turn.items.find(x=>x.type==='imageGeneration')?.savedPath,join(cwd,i+'.png'))
    assert.ok(JSON.stringify(result).length<1024)
  }
  console.log('PASS: private WebSocket, metadata resume, current and preceding turn text + image path; bytes:',count*bytes)
  // Another subscriber remains attached, as in a live Workshop pane.
  await observer.start()
  await observer.initialize()
  await observer.request('thread/resume',{threadId,excludeTurns:true})
  const events = []
  let dropped = 0
  const target = new CodexChannelTarget({
    name:'fixture', platform:'whatsapp', externalChatId:'owner', cwd, canonicalThreadId:threadId,
    client, bindings:new BindingStore(join(root,'bindings.json')), onEvent:event=>{
      events.push(event)
      if (event.type==='turn-started' && events.filter(e=>e.type==='turn-started').length===3) {
        dropped++
        client.websocket.terminate()
      }
    },
    turnInactivityTimeoutMs:30_000, completionPollIntervalMs:400, completionNotificationGraceMs:50,
  })
  const emit = client.emit.bind(client)
  let suppress = true
  client.emit = (name,...args) => name==='notification' && suppress ? true : emit(name,...args)
  try {
    for (let n=1;n<=4;n++) {
      await target.deliver({content:'probe',meta:{chat_id:'owner',message_id:String(n)}})
      assert.equal(target.isBusy(),false)
      assert.equal(requests,n)
      const answers = events.filter(e=>e.type==='final')
      assert.equal(answers.length,n)
      assert.equal(answers.at(-1).text,'answer-new-'+n)
      assert.equal(answers.at(-1).originals,undefined)
      suppress = false
    }
    assert.equal(dropped,1)
    assert.equal(events.filter(e=>e.type==='error').length,0)
    assert.equal(client.listenerCount('transport-close'),0)
    console.log('PASS: missing notifications, normal turn, mid-turn disconnect and follow-up; no stale images or replay')
  } finally { target.shutdown() }
} finally {
  model.close()
  model.closeAllConnections()
  await client.stop()
  await observer.stop()
  if (server?.pid && server.exitCode===null) {
    process.kill(-server.pid,'SIGTERM')
    for(let n=0; n<60 && server.exitCode===null && !server.signalCode; n++) await sleep(50)
  }
  rmSync(root,{recursive:true,force:true})
}
