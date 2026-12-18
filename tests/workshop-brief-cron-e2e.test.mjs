import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {createServer} from 'node:http'
import {mkdtemp,mkdir,symlink,writeFile,readFile,rm} from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {AntigravityTarget} from '../channels/core/src/antigravity-target.ts'
const exec=promisify(execFile),root=fileURLToPath(new URL('../',import.meta.url))

test('managed Codex brief: bounded status, no CLI output leakage, no replay when status is unavailable', async t=>{
 const dir=await mkdtemp(join(tmpdir(),'cron-codex-')),cfg=join(dir,'config'),calls=[]
 const server=createServer(async(req,res)=>{
  if(req.url==='/api/status')return res.end(JSON.stringify({runtime_targets:[{name:'reporter',runtime:'codex',alive:true}]}))
  if(req.url!=='/api/runtimes/active/reporter/deliver'){res.writeHead(404);res.end();return}
  let data='';for await(const b of req)data+=b
  calls.push(JSON.parse(data).content)
  res.end(JSON.stringify({ok:true,name:'reporter',delivery:'sent'}))
 })
 t.after(async()=>{server.closeAllConnections();server.close();await rm(dir,{recursive:true,force:true})})
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 await mkdir(join(dir,'shared/bin'),{recursive:true})
 for(const part of ['shared/ops','workshop','cron'])await symlink(join(root,part),join(dir,part))
 await mkdir(cfg)
 await writeFile(join(cfg,'native-services'),'systemd:v2\n')
 const cwd=join(dir,'work'),script=join(dir,'kb/skills/coros-health/scripts/coros-health.mjs')
 await mkdir(cwd);await mkdir(dirname(script),{recursive:true})
 await writeFile(join(cfg,'workshop.yaml'),'session: lab\nmates:\n  - name: reporter\n    cwd: '+cwd+'\n')
 await writeFile(script,"import {appendFileSync} from 'node:fs';if(process.argv[2]!=='wellness-sync'||process.argv[4]!==process.cwd())process.exit(1);appendFileSync('refresh-count','1');console.log(JSON.stringify({remote:{status:'partial'},hidden:'private-canary'}))")
 await writeFile(join(cfg,'cron.yaml'),'jobs:\n  - name: daily-brief\n    kind: inject-prompt\n    command: "/daily-brief"\n    mate: reporter\n    schedule: "daily 07:00"\n')
 const env={PATH:process.env.PATH, HOME:process.env.HOME,NVM_DIR:dir,KA_HOME:dir,KA_CONFIG_DIR:cfg,KA_STATE_DIR:join(dir,'state'),
   KA_CRON_LOG_DIR:dir,KA_CHANNEL_PORT:String(server.address().port),KA_MANAGED_TASK:'1'}
 for(const expected of ['系统运行：工作区备份：缺少本期记录（上次成功 2031-03-04 03:01）。','系统运行：未核验。']){
  const line=calls.length?'private-canary':expected
  await writeFile(join(dir,'shared/bin/ka'),'#!/bin/sh\n[ "$*" = "cron report --json" ] || exit 1\necho \''+
    JSON.stringify({brief:line,detail:'private-canary'})+'\'\n',{mode:0o700})
  await exec('bash',[join(root,'cron/ops/cron-run.sh'),'daily-brief'],{env,timeout:15000})
  const [prompt,footer]=calls.at(-1).split('\nKA_CRON_SYSTEM=')
  assert.equal(prompt,'/daily-brief\nKA_CRON_WELLNESS=partial')
  assert.equal(footer,expected)
  assert.doesNotMatch(calls.at(-1),/private-canary/)
 }
 assert.equal(calls.length,2)
 assert.equal(await readFile(join(cwd,'refresh-count'),'utf8'),'11')
 const logs=await readFile(join(dir,'daily-brief.log'),'utf8')
 assert.equal(logs.match(/^ka-result: ok$/gm)?.length,2)
 assert.doesNotMatch(logs,/private-canary/)
})

// Eight separate runner invocations. Bound each one as in the Codex case;
// don't share one turn's deadline across sequential cold starts.
const turnLimit=15000
test('actual cron runner → route → actual host/gateway → synthetic ACP → delivery: receipt-only fails; degraded report delivers once', {skip:process.env.KA_TEST_SANDBOX!=='1',timeout:9*turnLimit},async t=>{
 const dir=await mkdtemp(join(tmpdir(),'brief-e2e-')),ka=join(dir,'ka'),state=join(dir,'state'),cwd=join(dir,'work'),profile=join(dir,'profile'),cfg=join(ka,'config')
 const put=async(p,s,mode=0o600)=>{await mkdir(dirname(p),{recursive:true,mode:0o700});await writeFile(p,s,{mode})}
 let target,host;const finals=[],errors=[],submissions=[]
 const server=createServer(async(req,res)=>{try{
   let data='';for await(const chunk of req)data+=chunk
   const url=req.url
   if(url==='/api/status')return res.end(JSON.stringify({runtime_targets:[{name:'main',runtime:'antigravity',alive:true}]}))
   if(req.method==='POST'&&url==='/api/runtimes/antigravity/main'){
    const s=JSON.parse(data),{generation,model,cwd,sessionId}=s
    target=new AntigravityTarget('main',join(state,'antigravity/main.sock'),generation,{threadId:sessionId,cwd,model},dir,async(e)=>{if(e.type==='final')finals.push(e.text);if(e.type==='error')errors.push(e.error.message)})
    return res.end('{}')
   }
   if(url==='/api/runtimes/active/main/deliver'){
    const {content}=JSON.parse(data);submissions.push(content);await target.deliver({content,meta:{source:'cron'}});return res.end('{"ok":true,"name":"main"}')
   }
   res.end('{}')
 }catch{res.statusCode=502;res.end('{}')}})
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 t.after(async()=>{if(host&&host.exitCode===null&&host.signalCode===null){const done=new Promise(ok=>host.once('exit',ok));host.stdin.end();host.kill();const timeout=setTimeout(()=>host.kill('SIGKILL'),1500);await done;clearTimeout(timeout)}server.closeAllConnections();await new Promise(ok=>server.close(ok));await rm(dir,{recursive:true,force:true})})
 await mkdir(cwd);await mkdir(ka);for(const name of ['shared/ops','workshop','cron']){
   await mkdir(dirname(join(ka,name)),{recursive:true});await symlink(join(root,name),join(ka,name))
 }
 await put(join(ka,'shared/bin/ka'),'#!/bin/sh\necho \'{"brief":"系统运行：工作区备份：缺少本期记录。","ignore":"private-canary"}\'\n',0o700)
 await put(join(cfg,'config.yaml'),'channels: {inject: [other]}\n')
 if(process.env.KA_TEST_NO_KB==='1')await put(join(cfg,'kb-disabled'),'')
 await put(join(cfg,'cron.yaml'),'jobs:\n  - name: daily-brief\n    schedule: "daily 07:00"\n    kind: inject-prompt\n    mate: main\n    command: "/daily-brief"\n    enabled: "true"\n')
 await put(join(cfg,'antigravity-tools/main.json'),JSON.stringify({version:1,skills:['daily-brief'],daily:['skill_read','coros_wellness_refresh'],unattended:['skill_read']}))
 const marker=join(cfg,'antigravity-tools/main.local-cron')
 await put(marker,'daily-brief\n')
 await put(join(ka,'kb/skills/coros-health/scripts/coros-health.mjs'),"import {appendFileSync} from 'node:fs'; if(process.argv[2]!=='wellness-sync')process.exit(1);appendFileSync('refresh-count','1');console.log(JSON.stringify({remote:{status:'partial'},private_decoy:'secret-fixture-marker'}))")
 await put(join(profile,'.gemini/antigravity-cli/settings.json'),'{"useG1Credits":false}')
 await put(join(profile,'.plan-attested'),'{"class":"Pro","source":"official CLI statusLine.plan_tier"}')
 const peer=join(dir,'peer');await put(peer,'#!/bin/sh\nexec '+process.execPath+' '+join(root,'labs/antigravity-acp/test/fake-acp.mjs')+' brief\n',0o700)
 const env={...process.env,KA_HOME:ka,KA_STATE_DIR:state,KA_CONFIG_DIR:cfg,KA_AGY_BIN:peer,KA_AGY_PROFILE:profile,KA_CHANNEL_PORT:String(server.address().port),KA_CRON_LOG_DIR:join(dir,'logs')}
 host=spawn(process.execPath,[join(root,'workshop/ops/runtimes/antigravity/host.mjs'),'main',cwd,'--model','gemini-b'],{env,stdio:['pipe','ignore','pipe']})
 let diag='';host.stderr.on('data',b=>{diag+=b});for(let i=0;i<120&&!target&&host.exitCode===null;i++)await delay(50)
 assert.ok(target,'fixture host did not register: '+diag)
 await rm(marker)
 const run=()=>exec('bash',[join(root,'cron/ops/cron-run.sh'),'daily-brief','--foreground'],{env,timeout:turnLimit})
 const rejected=()=>assert.rejects(run(),e=>e.code===1&&!e.killed&&/exit=1 name=daily-brief/.test(e.stdout)&&!/no pane resolved/.test(e.stderr))
 await put(join(cwd,'scenario'),'empty');await rejected()
 assert.deepEqual(finals,[]);assert.deepEqual(submissions,['/daily-brief\nKA_CRON_WELLNESS=partial'])
 assert.match(errors[0],/日报未生成/)
 await put(join(cwd,'scenario'),'valid');const out=await run()
 assert.match(out.stdout,/exit=0/);assert.doesNotMatch(out.stdout,/secret-fixture-marker/)
 assert.equal(finals.length,1);assert.match(finals[0],/健康/);assert.equal(errors.length,1)
 assert.deepEqual(submissions,['/daily-brief\nKA_CRON_WELLNESS=partial','/daily-brief\nKA_CRON_WELLNESS=partial'])
 assert.equal(await readFile(join(cwd,'refresh-count'),'utf8'),'11')
 for(const [scenario,expected,ok] of [['shell-cancel','IC',true],['shell-valid','I',true],['shell-empty','IC',false]]){
   await put(join(cwd,'passes'),'');await put(join(cwd,'scenario'),scenario)
   const n=finals.length,attempts=submissions.length
   if(ok)await run();else await rejected()
   assert.equal(await readFile(join(cwd,'passes'),'utf8'),expected)
   assert.equal(submissions.length,attempts+1);assert.equal(finals.length,n+Number(ok))
 }
 assert.equal(await readFile(join(cwd,'refresh-count'),'utf8'),'11111')
 await put(join(cfg,'native-services'),'systemd:v2\n')
 await put(join(cwd,'scenario'),'shell-valid')
 await run()
 assert.match(submissions.at(-1),/KA_CRON_SYSTEM=系统运行：工作区备份：缺少本期记录。$/)
 assert.doesNotMatch(submissions.at(-1),/private-canary/)
 assert.match(finals.at(-1),/系统运行：工作区备份：缺少本期记录。$/)
 await put(marker,'daily-brief\n')
 await put(join(cwd,'scenario'),'trusted')
 const n=finals.length,previous=submissions.length
 await run()
 assert.equal(finals.length,n+1);assert.equal(submissions.length,previous+1)
 assert.equal(await readFile(join(cwd,'clock-check'),'utf8'),'Thursday')
 assert.equal(await readFile(join(cwd,'refresh-count'),'utf8'),'1111111')
 assert.match(finals.at(-1),/系统运行：工作区备份：缺少本期记录。$/)
 const consumed=submissions.at(-1)
 assert.match(consumed,/^\/_workshop_local_job\/[a-f0-9-]{36}$/)
 await assert.rejects(target.deliver({content:consumed,meta:{source:'cc'}}))
 await assert.rejects(target.deliver({content:'/_workshop_local_job/not-issued',meta:{source:'cron'}}))
 await put(join(cwd,'scenario'),'shell-valid');await put(join(cwd,'passes'),'')
 await target.deliver({content:'/daily-brief\nKA_CRON_WELLNESS=partial',meta:{source:'cc'}})
 assert.equal(await readFile(join(cwd,'passes'),'utf8'),'I') // synthetic peer requires native shell DENIED
 assert.equal(await readFile(join(cwd,'refresh-count'),'utf8'),'1111111')
 await put(join(cwd,'scenario'),'verification')
 const nn=finals.length,ns=submissions.length
 await rejected()
 assert.equal(finals.length,nn);assert.equal(submissions.length,ns+1)
 assert.match(errors.at(-1),/Google 要求本人验证/)
 assert.doesNotMatch(errors.at(-1),/SYNTHETIC-one|accounts\.google\.com/)
})
