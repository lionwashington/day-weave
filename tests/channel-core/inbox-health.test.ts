import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync, spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import * as tg from '../../channels/telegram/tests/harness.ts'

test('a slow, bounded inbox probe can finish after the HTTP deadline without cross-target cache hits', async t => {
  const root=mkdtempSync(join(tmpdir(),'slow-probe-'))
  const previous={...process.env}
  t.after(()=>{process.env=previous;rmSync(root,{recursive:true,force:true})})
  mkdirSync(join(root,'config'))
  mkdirSync(join(root,'shared','ops'),{recursive:true})
  writeFileSync(join(root,'config','copyparty-inbox.json'),'{}')
  writeFileSync(join(root,'shared','ops','copyparty-inbox.py'),`
import json,sys,time
names=json.load(sys.stdin)
time.sleep(1.2)
print(json.dumps(dict(ready=True,server=True,mount=True,reserve_ok=True,unavailable=[])))
`)
  Object.assign(process.env,{KA_HOME:root,KA_CONFIG_DIR:join(root,'config'),KA_NATIVE_PYTHON:'python3'})
  const {inboxHealth}=await import(new URL('../../channels/core/src/copyparty.ts?slow',import.meta.url).href)
  const slow=inboxHealth(['a'])
  assert.equal(inboxHealth(['a']),slow)
  assert.equal((await slow).ready,false)
  assert.equal((await inboxHealth(['b'])).ready,false)
  await new Promise(done=>setTimeout(done,1050))
  assert.equal((await inboxHealth(['a'])).ready,true)
  assert.equal((await inboxHealth(['b'])).ready,false)
  await new Promise(done=>setTimeout(done,900))
})

test('missing storage is a separate fault, text and polling remain available', async t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'inbox-health-'))
  const previous = {...process.env}
  t.after(()=>{
    process.env = previous
    rmSync(sandbox, {recursive:true, force:true})
  })
  const src=fileURLToPath(new URL('../../',import.meta.url))
  for (const name of ['shared','channels']) symlinkSync(join(src,name),join(sandbox,name))
  const config = join(sandbox,'config')
  mkdirSync(config)
  const inboxConfig=readFileSync(join(src,'config/copyparty-inbox.example.json'),'utf8')
  writeFileSync(join(config,'copyparty-inbox.json'), inboxConfig)
  Object.assign(process.env,{KA_HOME:sandbox,KA_CONFIG_DIR:config,KA_STATE_DIR:join(sandbox,'state')})
  delete process.env.KA_CONFIG
  execFileSync('python3',['-I',join(src,'shared/ops/copyparty-inbox.py'),'init'])
  const bot=await tg.startMockTelegram()
  const d=await tg.startDaemon({apiRoot:bot.url,inboxConfig})
  try {
    const a=await tg.connectClient(d.baseUrl,'alpha')
    try {
      const status=await fetch(d.baseUrl+'/api/status').then(r=>r.json())
      assert.equal(status.attachments.ready,false)
      assert.equal(status.attachments.server,false)
      assert.deepEqual(status.attachments.unavailable,['alpha'])
      assert.doesNotMatch(JSON.stringify(status.attachments),/private|accounts|spool/)
      writeFileSync(join(config,'config.yaml'),readFileSync(join(d.dataDir,'config.yaml')))
      const cli=spawnSync('bash',[join(src,'shared/bin/ka'),'channel','status','--json'],{encoding:'utf8'})
      assert.equal(cli.status,1)
      assert.equal(JSON.parse(cli.stdout).attachments.mount,false)
      bot.push({update_id:100,message:{message_id:100,date:1,from:{id:12345},
        chat:{id:12345,type:'private'},text:'to alpha: still here'}})
      assert.ok(await tg.waitFor(()=>a.received[0]?.content==='still here'))
    } finally {await a.close()}
  } finally {await d.stop();await bot.close()}
})
