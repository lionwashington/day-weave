import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile,execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'
import {callHost} from '../../channels/core/src/antigravity-target.ts'
const exec=promisify(execFile)
test('real host SIGKILL, duplicate start and stale daemon registration: only the exact live pane is ready', {skip:process.env.KA_TEST_SANDBOX!=='1',timeout:30000},async()=>{
 const root=fileURLToPath(new URL('../../',import.meta.url))
 const dir=await mkdtemp(join(tmpdir(),'host-restart-')),ka=join(dir,'ka'),work=join(dir,'work'),profile=join(dir,'profile'),state=join(dir,'state'),s=join(dir,'mux'),bin=join(dir,'fixture'),wrapper=join(dir,'tmux'),host=join(root,'workshop/ops/runtimes/antigravity/host.mjs')
 const mux=(...a:string[])=>execFileSync('tmux',['-S',s,...a],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
 const status=async()=>{const r=await callHost(join(state,'antigravity/main.sock'),'/status','');let b='';for await(const p of r)b+=p;return JSON.parse(b)}
 let advertised='stale'
 const registrar=createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({result:{alive:true,runtime:'antigravity',threadId:advertised}}))})
 await new Promise<void>(ok=>registrar.listen(0,'127.0.0.1',ok));const port=String((registrar.address() as any).port)
 const wait=async(fn:()=>any)=>{for(let i=0;i<100;i++){try{const v=await fn();if(v)return v}catch{}await sleep(60)}throw Error('state deadline')}
 try{
  await mkdir(ka);await mkdir(work);await mkdir(join(profile,'.gemini','antigravity-cli'),{recursive:true,mode:0o700})
  await writeFile(join(profile,'.plan-attested'),'{"class":"Pro","source":"official CLI statusLine.plan_tier"}')
  await writeFile(join(profile,'.gemini/antigravity-cli/settings.json'),'{"useG1Credits":false}')
  const quote=(path:string)=>"'"+path.replaceAll("'","'\\''")+"'"
  await writeFile(bin,'#!/bin/sh\nexec '+quote(process.execPath)+' '+quote(join(root,'labs/antigravity-acp/test/fake-acp.mjs'))+' workbench\n',{mode:0o700})
  await writeFile(wrapper,'#!/bin/sh\nexec tmux -S '+quote(s)+' "$@"\n',{mode:0o700})
  const env={...process.env,KA_HOME:ka,KA_STATE_DIR:state,KA_AGY_PROFILE:profile,KA_AGY_BIN:bin,KA_CHANNEL_PORT:port,TMUX_BIN:wrapper,KA_RUNTIMES_DIR:join(root,'workshop/ops/runtimes')}
  const argv=['env',...Object.entries(env).filter(([k])=>k.startsWith('KA_')).map(([k,v])=>k+'='+v),process.execPath,host,'main',work,'--model','gemini-b']
  mux('new-session','-d','-s','test',...argv);const pane=mux('display-message','-p','-t','test:0','#{pane_id}')
  mux('set-option','-w','-t',pane,'remain-on-exit','on');mux('set-option','-p','-t',pane,'@ka_channel','main')
  const check=()=>exec('/bin/bash',['-c','source "$2"; ka_channel_port(){ echo "$KA_CHANNEL_PORT"; }; runtime::post_launch "$1"','check',pane,join(root,'workshop/ops/runtimes/antigravity/launch.sh')],{env,timeout:8000})
  const initial=await wait(status)
  assert.equal(initial.pid,Number(mux('display-message','-p','-t',pane,'#{pane_pid}')))
  advertised=initial.id;await check()
  await assert.rejects(exec(process.execPath,[host,'main',work,'--model','gemini-b'],{env}),e=>String(e.stderr).includes('mate_locked'))
  assert.equal((await status()).generation,initial.generation)
  process.kill(initial.pid,'SIGKILL');await wait(()=>mux('display-message','-p','-t',pane,'#{pane_dead}')==='1')
  await assert.rejects(check()) // stale positive registration retained deliberately
  mux('respawn-pane','-k','-t',pane,...argv)
  const next=await wait(async()=>{const h=await status();return h.alive&&h.generation!==initial.generation&&h})
  assert.equal(next.id,initial.id);await check()
  const r=await callHost(join(state,'antigravity/main.sock'),'/turn',next.generation,{content:'after hard stop'})
  let out='';for await(const p of r)out+=p;assert.equal(JSON.parse(out.trim().split('\n').at(-1)!).text,'Response: after hard stop')
 }finally{try{mux('kill-server')}catch{}registrar.closeAllConnections();registrar.close();await rm(dir,{recursive:true,force:true})}
})
