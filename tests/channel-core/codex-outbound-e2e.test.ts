import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {connectClient,startDaemon,startMockTelegram,waitFor} from '../../channels/telegram/tests/harness.ts'
import {startFakeSocketServer} from '../codex-app-server/fake-socket-server.mjs'

test('tools-only file returns expire across consecutive Codex owner turns on the same session',async t=>{
  const tg=await startMockTelegram()
  const daemon=await startDaemon({apiRoot:tg.url})
  const cwd=daemon.dataDir,socketPath=join(cwd,'peer.sock'),statePath=join(cwd,'fake-state.json')
  writeFileSync(statePath,JSON.stringify({threads:{fixture:{id:'fixture',cwd,ephemeral:false,path:join(cwd,'fake.jsonl')}}}))
  const fakePath=fileURLToPath(new URL('../codex-app-server/fake-app-server.mjs',import.meta.url))
  const server=await startFakeSocketServer({socketPath,statePath,fakePath})
  t.after(async()=>{await daemon.stop();await server.close();await tg.close()})
  const register=await fetch(daemon.baseUrl+'/api/runtimes/codex',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({name:'artist',cwd,socket_path:socketPath,thread_id:'fixture'})})
  assert.ok(register.ok,await register.text())
  const tools=await connectClient(daemon.baseUrl,'artist',true)
  let update=0,prior=''
  const send=(text:string)=>tg.push({update_id:++update,message:{message_id:update,date:Math.floor(Date.now()/1000),
    from:{id:12345},chat:{id:12345,type:'private'},text:'to artist: '+text}})
  const stage=(reply_ref:string)=>tools.client.callTool({name:'reply',arguments:{chat_id:'current',reply_ref,files:['fixture.pdf']}})
  try{
    assert.ok(await waitFor(()=>tg.getUpdatesCount()>0,5000))
    for(const n of [1,2]){
      const content='fixture-'+n
      writeFileSync(join(cwd,'fixture.pdf'),content,{mode:0o600})
      // Hold the fake peer at a deterministic barrier until staging finishes.
      send('approve-me')
      assert.ok(await waitFor(()=>tg.sent().some(m=>m.text.includes('requests approval '+n)),8000))
      const {input}=JSON.parse(readFileSync(statePath,'utf8')).requests.filter((r:any)=>r.method==='turn/start').at(-1).params
      const ref=/Channel reply_ref=([a-f0-9-]{36})/.exec(input.at(-1).text)?.[1]
      assert.ok(ref && ref!==prior)
      assert.equal((await stage(prior||'expired')).isError,true)
      assert.ok(!(await stage(ref)).isError)
      writeFileSync(join(cwd,'fixture.pdf'),'changed')
      send('/approve '+n)
      assert.ok(await waitFor(()=>tg.documents.length===n,8000))
      assert.equal(tg.documents[n-1].toString(),content)
      assert.equal((await stage(ref)).isError,true)
      prior=ref
    }
  }finally{await tools.close()}
})
