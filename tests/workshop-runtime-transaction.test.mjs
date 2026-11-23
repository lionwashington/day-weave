import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawn} from 'node:child_process'
import {createServer} from 'node:http'
import {fileURLToPath} from 'node:url'
const controller=fileURLToPath(new URL('../workshop/ops/runtimes/switch-runtime.mjs',import.meta.url))
const wait=async predicate=>{for(let i=0;i<200;i++){if(predicate())return;await new Promise(r=>setTimeout(r,10))}throw Error('fixture timeout')}
async function setup(t){
 const root=mkdtempSync(join(tmpdir(),'runtime-tx-')),cwd=join(root,'workspace'),yaml=join(root,'config'),cli=join(root,'workshop.sh'),tm=join(root,'tmux')
 for(const d of [cwd,'codex-app-servers','antigravity','profile'])mkdirSync(d===cwd?d:join(root,d),{mode:0o700})
 const pref=join(root,'mate-runtimes','alpha.json'),journal=join(root,'mate-runtimes','alpha.switch.json')
 const ids={codex:'source-exact',antigravity:'destination-exact'},binding=r=>r==='codex'?join(root,'codex-app-servers/alpha.session.json'):join(root,'antigravity/alpha.antigravity.json')
 for(const r of Object.keys(ids))writeFileSync(binding(r),JSON.stringify({cwd,id:ids[r],threadId:ids[r]}))
 writeFileSync(yaml,'original\n')
 writeFileSync(tm,'#!/bin/sh\ncase "$*" in *"@ka_channel"*) echo alpha;; *pane_input_off*) echo 0;; esac\n',{mode:0o700})
 writeFileSync(cli,'#!/bin/sh\nexec curl -fs -XPOST "$FIXTURE_PORT/$1"\n',{mode:0o700})
 const x={runtime:'codex',held:false,busy:false,expected:null,starts:0,stops:0,failTarget:false,onStart:null,onRelease:null}
 const srv=createServer(async(req,res)=>{
   let raw='';for await(const b of req)raw+=b
   const data=raw?JSON.parse(raw):{},r=()=>x.runtime
   const reply=(ok,result)=>{res.writeHead(ok?200:409,{'content-type':'application/json'});res.end(JSON.stringify({ok,result,error:ok?undefined:'fixture guard'}))}
   if(req.url==='/stop'){x.stops++;x.runtime=null;return reply(true,{})}
   if(req.url==='/start'){
     x.starts++;const rt=existsSync(pref)?JSON.parse(readFileSync(pref)).runtime:'codex'
     if(x.onStart)await x.onStart(rt)
     if(rt==='antigravity'&&x.failTarget)return reply(false,{})
     x.runtime=rt;return reply(true,{})
   }
   if(data.action==='status')return reply(true,{alive:!!r(),runtime:r(),threadId:ids[r()],cwd,held:x.held,model:r()==='antigravity'?'gemini-a':undefined})
   if(data.action==='begin'){if(x.busy||x.held)return reply(false,{});x.held=true}
   if(data.action==='release'){assert.equal(data.thread_id,ids[r()]);if(x.onRelease)x.onRelease();else x.held=false}
   x.expected=data.next_runtime;reply(true,{})
 })
 await new Promise(ok=>srv.listen(0,'127.0.0.1',ok))
 t.after(async()=>{srv.closeAllConnections();await new Promise(ok=>srv.close(ok));rmSync(root,{recursive:true,force:true})})
 const run=({recover=0,pane='%1',dest='antigravity',base='codex'}={})=>{
   const proc=spawn(process.execPath,[controller,'switch-runtime','alpha','alpha',cwd,base,dest,'',yaml,cli,''+srv.address().port,'0',''+recover],
     {env:{PATH:process.env.PATH,HOME:root,KA_STATE_DIR:root,KA_SWITCH_PANE:pane,KA_AGY_PROFILE:join(root,'profile'),KA_AGY_BIN:tm,TMUX_BIN:tm,FIXTURE_PORT:'http://127.0.0.1:'+srv.address().port},stdio:['ignore','pipe','pipe']})
   let out='';proc.stdout.on('data',b=>out+=b);proc.stderr.on('data',b=>out+=b)
   return {proc,done:new Promise(ok=>proc.once('close',(code,signal)=>ok({code,signal,out})))}
 };return {x,run,pref,journal,yaml,root}
}
test('busy: no stop, source preference and workspace stay untouched',async t=>{
 const f=await setup(t);f.x.busy=true;assert.notEqual((await f.run().done).code,0)
 assert.equal(f.x.stops,0);assert.equal(existsSync(f.pref),false);assert.equal(f.x.held,false)
})
test('failed candidate restores exact source before releasing; no destination preference left',async t=>{
 const f=await setup(t);f.x.failTarget=true;assert.notEqual((await f.run().done).code,0)
 assert.equal(f.x.runtime,'codex');assert.equal(f.x.held,false);assert.equal(existsSync(f.pref),false);assert.equal(JSON.parse(readFileSync(f.journal)).phase,'rolled-back')
})
test('controller death while awaiting drain; live lock rejects competitors; recovery reconciles without restart',async t=>{
 const f=await setup(t);f.x.onRelease=()=>{}
 const first=f.run();await wait(()=>existsSync(f.journal)&&JSON.parse(readFileSync(f.journal)).phase==='releasing')
 assert.notEqual((await f.run().done).code,0);assert.equal(f.x.starts,1)
 first.proc.kill('SIGKILL');assert.equal((await first.done).signal,'SIGKILL')
 f.x.onRelease=null
 assert.equal((await f.run({recover:1,base:'antigravity'}).done).code,0);assert.equal(f.x.starts,1);assert.equal(f.x.held,false)
})
test('concurrent manual config edit stops commit; hold retained without undoing user edit',async t=>{
 const f=await setup(t);f.x.onStart=()=>writeFileSync(f.yaml,'manual\n')
 assert.notEqual((await f.run().done).code,0);assert.equal(readFileSync(f.yaml,'utf8'),'manual\n')
 assert.equal(f.x.held,true);assert.equal(JSON.parse(readFileSync(f.journal)).phase,'recovery-required')
})
test('offline switch only records startup preference; no native process is started',async t=>{
 const f=await setup(t);f.x.runtime=null;assert.equal((await f.run({pane:''}).done).code,0)
 assert.equal(f.x.starts,0);assert.equal(f.x.stops,0);assert.equal(f.x.runtime,null);assert.equal(JSON.parse(readFileSync(f.pref)).runtime,'antigravity')
})
