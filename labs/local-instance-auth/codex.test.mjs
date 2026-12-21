// Explicit opt-in: no login, no real profile or model turn. Exercise just
// the installed CLI's local transport against a new temporary private socket.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, existsSync, statSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { createRequire } from 'node:module'
const WebSocket = createRequire(new URL('../../shared/cli/package.json',import.meta.url))('ws')
import {fileURLToPath} from 'node:url'

test('real Codex: two clients share a private Unix endpoint without a TCP listener', {timeout:30000}, async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()),'ka-cdx-'))
  const run=join(home,'state/local-auth')
  mkdirSync(run,{recursive:true,mode:0o700})
  const socketPath = join(run,'c-0123abcd.sock')
  const child = spawn('codex', ['-c','check_for_update_on_startup=false','app-server','--listen','unix://'+socketPath],
    {cwd:home,env:{HOME:home,CODEX_HOME:home,PATH:process.env.PATH},stdio:'ignore'})
  const done = once(child,'exit')
  const peers = []
  t.after(async()=>{
    for (const c of peers) c.terminate()
    if (child.exitCode===null && !child.signalCode) child.kill('SIGTERM')
    const timeout = setTimeout(()=>child.kill('SIGKILL'),2500)
    try { await done } finally { clearTimeout(timeout); rmSync(home,{recursive:true,force:true}) }
  })
  for(let i=0;i<100 && !existsSync(socketPath) && child.exitCode===null;i++)await sleep(80)
  assert.ok(existsSync(socketPath),'CLI did not create Unix socket')
  assert.ok(statSync(socketPath).isSocket())
  assert.equal(statSync(home).mode&0o077,0)
  const env={KA_HOME:home,HOME:home,CODEX_HOME:home,PATH:process.env.PATH}
  const endpoint='unix://'+socketPath
  const probe=fileURLToPath(new URL('../../workshop/ops/runtimes/codex/probe-ready.mjs',import.meta.url))
  const opt={cwd:home,env,encoding:'utf8',timeout:10000}
  const check=spawnSync(process.execPath,[probe,endpoint,'','3000'],opt)
  assert.equal(check.status,0,check.stderr)
  assert.ok(JSON.parse(check.stdout).ok)
  const client=new URL('../../channels/core/src/codex/app-server-client.ts',import.meta.url)
  const runClient="import {AppServerClient} from '"+client.href+"';"+
    "const c=new AppServerClient({endpoint:process.argv[1]}); await c.start();await c.initialize();"+
    "if((await c.request('thread/list',{limit:1})).data.length)process.exit(2);await c.stop()"
  const result=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',runClient,endpoint],opt)
  assert.equal(result.status,0,result.stderr)
  for (const name of ['first','second']) {
    const c = new WebSocket('ws+unix://'+socketPath+':/', {handshakeTimeout:3500})
    peers.push(c)
    await once(c,'open')
    const message = once(c,'message',{signal:AbortSignal.timeout(5000)})
    c.send(JSON.stringify({id:1,method:'initialize',params:{clientInfo:{name,version:'1'}}}))
    const init = JSON.parse((await message)[0].toString())
    assert.ok(init.result?.userAgent)
    c.send(JSON.stringify({method:'initialized',params:{}}))
  }
  for (const c of peers) {
    const reply = new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('no response')),4000)
      c.on('message',data=>{
        const msg=JSON.parse(data.toString())
        if(msg.id===2){ clearTimeout(timer); resolve(msg) }
      })
    })
    c.send(JSON.stringify({id:2,method:'thread/list',params:{limit:1}}))
    assert.deepEqual((await reply).result?.data,[])
  }
})
