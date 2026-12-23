import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs'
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
  const busy=async()=> (await (await fetch(daemon.baseUrl+'/api/status')).json())
    .runtime_targets.find((row:any)=>row.name==='artist')?.busy
  assert.equal(await busy(),false)
  let update=0,prior=''
  const send=(text:string)=>tg.push({update_id:++update,message:{message_id:update,date:Math.floor(Date.now()/1000),
    from:{id:12345},chat:{id:12345,type:'private'},text:'to artist: '+text}})
  const stage=(reply_ref:string)=>tools.client.callTool({name:'reply',arguments:{chat_id:'current',reply_ref,files:['fixture.pdf']}})
  try{
    assert.ok(await waitFor(()=>tg.getUpdatesCount()>0,5000))
    const images=join(realpathSync(cwd),'codex-fixture','generated_images','fixture')
    mkdirSync(images,{recursive:true})
    const file=join(images,'image.png')
    const png=Buffer.from('89504e470d0a1a0a010203','hex')
    writeFileSync(file,png,{mode:0o600})
    const oldReply=(args:object,chat_id='current')=>tools.client.callTool({
      name:'reply',arguments:{chat_id,text:'@files:'+JSON.stringify(args)}})
    for(const n of [1,2,3]){
      const content='fixture-'+n
      writeFileSync(join(cwd,'fixture.pdf'),content,{mode:0o600})
      // Hold the fake peer at a deterministic barrier until staging finishes.
      send('approve-me')
      assert.ok(await waitFor(()=>tg.sent().some(m=>m.text.includes('requests approval '+n)),8000))
      assert.equal(await busy(),true)
      const {input}=JSON.parse(readFileSync(statePath,'utf8')).requests.filter((r:any)=>r.method==='turn/start').at(-1).params
      const ref=/Channel reply_ref=([a-f0-9-]{36})/.exec(input.at(-1).text)?.[1]
      assert.ok(ref && ref!==prior)
      assert.equal((await stage(prior||'expired')).isError,true)
      if(n===1)assert.ok(!(await stage(ref)).isError)
      else if(n===2){
        const req={reply_ref:ref,files:[file]}
        assert.ok((await oldReply({...req,reply_ref:prior})).isError)
        assert.ok((await oldReply({...req,text:'must not send'})).isError)
        assert.ok((await oldReply({...req,chat_id:'other'})).isError)
        assert.ok((await oldReply(req,'12345')).isError)
        assert.ok(!(await oldReply(req)).isError)
        // The old and new API share the same turn, byte snapshot and quota.
        assert.ok(!(await tools.client.callTool({name:'reply',arguments:{chat_id:'current',...req}})).isError)
      }else{
        assert.ok(!(await tools.client.callTool({name:'reply',arguments:{chat_id:'current',reply_ref:ref,
          files:[join(realpathSync(cwd),'fixture.pdf')]}})).isError)
      }
      writeFileSync(join(cwd,'fixture.pdf'),'changed')
      send('/approve '+n)
      assert.ok(await waitFor(()=>tg.documents.length===n,8000))
      assert.deepEqual(tg.documents[n-1],n===2?png:Buffer.from(content))
      assert.ok(!tg.sent().some(m=>m.text.includes('@files:')||m.text.includes(ref)))
      assert.equal((await stage(ref)).isError,true)
      assert.ok((await oldReply({reply_ref:ref,files:[file]})).isError)
      prior=ref
    }
  }finally{await tools.close()}
})
