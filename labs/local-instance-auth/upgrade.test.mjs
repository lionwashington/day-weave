// Exercise install.sh without --switch and start only our sandbox daemon in
// the foreground. No production channels, tmux server, providers or services.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, realpathSync, readFileSync, writeFileSync, rmSync, unlinkSync, chmodSync, statSync, existsSync, symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createServer} from 'node:net'
import {spawn, execFile} from 'node:child_process'
import {once} from 'node:events'
import {promisify} from 'node:util'
import {setTimeout as sleep} from 'node:timers/promises'
import {startMockTelegram} from '../../channels/telegram/tests/harness.ts'
import {localFetch,paths,credential} from '../../shared/ops/local-auth.mjs'

const repo=fileURLToPath(new URL('../../',import.meta.url))
const run=promisify(execFile)

test('installed KB-free channel: legacy → offline enable → live rotation → upgrade → missing key recovery',
  {timeout:120000},async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'ka-up-'))
  const ka=join(root,'ka'), cfg=join(ka,'config')
  const bot=await startMockTelegram()
  const env={PATH:process.env.PATH,HOME:root,KA_HOME:ka,TELEGRAM_API_ROOT:bot.url,
    KA_NATIVE_CHANNEL:'1',KA_CLAUDE_SETTINGS:join(root,'unused.json'),TMUX_TMPDIR:root}
  const opts={cwd:repo,env,timeout:30000}
  let child
  async function stop(){
    if(child && child.exitCode===null&&!child.signalCode){
      const done=once(child,'exit')
      const timeout=setTimeout(()=>child.kill('SIGKILL'),7000)
      try{child.kill();await done}finally{clearTimeout(timeout)}
    }
  }
  t.after(async()=>{await stop();await bot.close();rmSync(root,{recursive:true,force:true})})
  mkdirSync(cfg,{recursive:true,mode:0o700})
  const socket=createServer()
  socket.listen(0,'127.0.0.1')
  await once(socket,'listening')
  const port=socket.address().port
  await new Promise(ok=>socket.close(ok))
  const url='http://127.0.0.1:'+port+'/api/status'
  const conf='channel_kind: telegram\nchannels:\n  telegram:\n    poll_timeout: 1\n    port: '+port+'\n'
  writeFileSync(join(cfg,'config.yaml'),conf)
  writeFileSync(join(cfg,'kb-disabled'),'')
  writeFileSync(join(cfg,'secrets.yaml'),'channels:\n  telegram:\n    token: test-token\n    owner_chat_id: 501\n',{mode:0o600})
  const install=part=>run('bash',['install.sh','--only',part],opts)
  const cli=async(...args)=>JSON.parse((await run(join(ka,'shared/bin/ka'),args,opts)).stdout)
  const auth=(...args)=>cli('auth',...args)
  const p=paths(env)
  async function start(){
    child=spawn('bash',[join(ka,'channels/telegram-daemon/daemon.sh')],{env,cwd:root,stdio:'ignore'})
    for(let i=0;i<100;i++){
      assert.equal(child.exitCode,null,'fixture daemon exited early')
      try{
        const s=await (await localFetch('channel',url,{},p)).json()
        if(s.pid===child.pid&&s.inbound_health==='healthy')return
      }catch{}
      await sleep(100)
    }
    assert.fail('daemon not ready')
  }
  await install('ka')
  await assert.rejects(auth('enable'))
  await install('telegram-daemon')
  assert.equal((await auth('status')).mode,'legacy')
  const blocked=async (field,...args)=>{
    await assert.rejects(auth('doctor',...args), e=>{
      assert.equal(e.code,1)
      assert.ok(!e.stdout.includes(root)&&!e.stdout.includes('test-token'))
      return JSON.parse(e.stdout).issues.includes(field)
    })
    if (!args.length) {
      await assert.rejects(auth('enable','--drained','--execute'))
      assert.ok(!existsSync(p.keys))
    }
  }
  const pane=join(ka,'workshop/ops/runtimes/codex/bin/start-pane.sh')
  for(const rel of ['current/start.sh','current/status.sh','current/stop.sh','status.sh']){
    const script=join(ka,'channels/telegram-daemon',rel)
    const original=readFileSync(script)
    try{
      writeFileSync(script,'#!/bin/bash\n# stale component launcher\n')
      await blocked('reader_versions')
    }finally{writeFileSync(script,original)}
  }
  // Byte lengths, not JS string lengths. Also cover paths that fit the
  // Channel socket but not the longer Codex endpoint.
  for(const size of [106,100]){
    const suffix='/local-auth/channel.sock'
    const state=root+'/'+'测'+'x'.repeat(size-Buffer.byteLength(root+'/测'+suffix))
    mkdirSync(state,{mode:0o700})
    env.KA_STATE_DIR=state
    try{
      await blocked('socket_path')
      await assert.rejects(auth('enable'))
      assert.equal(existsSync(join(state,'local-auth')),false)
    }finally{delete env.KA_STATE_DIR}
  }
  const saved=readFileSync(pane)
  writeFileSync(pane,'#!/bin/bash\n# incompatible test launcher\n')
  await blocked('reader_versions')
  writeFileSync(pane,saved)
  const secret=join(cfg,'secrets.yaml')
  chmodSync(secret,0o644)
  await blocked('secrets')
  assert.equal(statSync(secret).mode&0o777,0o644)
  chmodSync(secret,0o600)
  // Workdir inside HOME, but neither it nor HOME prevents traversal.
  const board=join(root,'temporary-work'),link=join(ka,'indirect')
  mkdirSync(board)
  symlinkSync(board,link,'dir')
  const workshop=join(cfg,'workshop.yaml')
  writeFileSync(workshop,'mates:\n  - name: main\n    cwd: '+link+'\n')
  chmodSync(root,0o755)
  chmodSync(ka,0o700)
  chmodSync(board,0o755)
  await blocked('workspace:1')
  await blocked('additional','--path',board)
  chmodSync(board,0o700)
  if (process.platform==='linux' && existsSync('/usr/bin/setfacl')) {
    await run('/usr/bin/setfacl',['-m','d:o::rx',board],opts)
    await blocked('workspace:1')
    await run('/usr/bin/setfacl',['-k',board],opts)
  }
  assert.equal((await auth('doctor','--path',board)).ok,true)
  assert.equal((await auth('status')).mode,'legacy')
  // Simulate the supervised launch window between taking the lock and
  // publishing a PID. No system services are involved.
  const lock=join(ka,'channels/telegram-daemon/.daemon.lock')
  const holding=spawn('python3',['-IB','-c',
    'import sys,fcntl; f=open(sys.argv[1],"a"); fcntl.flock(f,fcntl.LOCK_EX); print(1,flush=True); sys.stdin.read()',lock],
    {env,cwd:root,stdio:['pipe','pipe','ignore']})
  const released=once(holding,'exit')
  try{
    await once(holding.stdout,'data',{signal:AbortSignal.timeout(5000)})
    await assert.rejects(auth('enable','--drained','--execute'))
    assert.ok(!existsSync(p.keys))
  }finally{holding.stdin.end();await released}
  await start()
  await assert.rejects(auth('enable','--drained','--execute'))
  assert.equal((await auth('status')).mode,'legacy')
  await stop()
  await auth('enable','--drained','--execute')
  await start()
  assert.equal((await cli('channel','status','--json')).pid,child.pid)
  const first=credential(p)
  await auth('rotate','--execute')
  assert.ok(first!==credential(p))
  assert.equal((await cli('channel','status','--json')).pid,child.pid)
  await stop()
  const second=credential(p)
  await install('ka')
  await install('telegram-daemon')
  assert.ok(second===credential(p))
  unlinkSync(join(p.keys,'key'))
  await assert.rejects(auth('status'))
  await assert.rejects(auth('enable','--drained','--execute'))
  await auth('recover','--drained','--execute')
  assert.ok(second!==credential(p))
  await start()
  assert.equal((await cli('channel','status','--json')).pid,child.pid)
  assert.equal(readFileSync(join(cfg,'config.yaml'),'utf8'),conf)
})
