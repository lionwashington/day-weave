import test from 'node:test'
import assert from 'node:assert/strict'
import {connect} from '../workshop/ops/runtimes/antigravity/adapter.mjs'
import {mkdtemp,mkdir,rm,readFile,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setImmediate as nextIO} from 'node:timers/promises'
const fake=fileURLToPath(new URL('../labs/antigravity-acp/test/fake-acp.mjs',import.meta.url))
async function config(t,mode='workbench'){
 const root=await mkdtemp(join(tmpdir(),'turn-life-')),cwd=join(root,'work'),home=join(root,'home')
 await mkdir(cwd);await mkdir(home)
 t.after(()=>rm(root,{recursive:true,force:true}))
 return {binary:process.execPath,args:[fake,mode],cwd,home,deadline:1500}
}
async function setup(t,settings){
 const p=await connect({...await config(t),...settings})
 t.after(()=>p.close());await p.open();await p.model('gemini-b');return p
}
test('months of clock time: silence and later progress do not expire, warn, restart or replay a native turn',{timeout:10000},async t=>{
 const p=await setup(t), day=86400000
 // Only the adapter clock is accelerated; the ACP peer, SDK transport and I/O are real.
 t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()})
 const started=Promise.withResolvers(),checkpoint=Promise.withResolvers()
 const turn=p.prompt('long-checkpoint',chunk=>{if(chunk==='started')started.resolve();if(chunk==='checkpoint')checkpoint.resolve()})
 let settled=false;turn.then(()=>{settled=true},()=>{settled=true})
 await started.promise
 for(const ms of [5*60000,25*60000,90*60000,90*day]){
   t.mock.timers.tick(ms);await nextIO()
   assert.equal(settled,false);assert.equal(p.isAlive(),true)
 }
 assert.equal(p.progressStatus().native_idle_s,(90*day+2*3600000)/1000)
 await writeFile(join(p.cwd,'checkpoint'),'1');await checkpoint.promise
 assert.deepEqual(p.progressStatus(),{native_idle_s:0})
 t.mock.timers.tick(15*day);await nextIO();assert.equal(settled,false)
 await writeFile(join(p.cwd,'finish'),'1');assert.equal(await turn,'startedcheckpointfinish')
 assert.deepEqual(p.progressStatus(),{native_idle_s:null})
 assert.equal((await readFile(join(p.cwd,'submitted.jsonl'),'utf8')).trim().split('\n').length,1)
 assert.equal(await p.prompt('next'),'Response: next')
})
test('unresponsive initialization still has a control-request deadline',async t=>{
 await assert.rejects(connect({...await config(t,'unresponsive-init'),deadline:300}),{code:'deadline_exceeded'})
})
test('child exit still ends an unlimited prompt',async t=>{
 const p=await setup(t)
 await assert.rejects(p.prompt('crash-once'),e=>['runtime_exited','acp_request_failed'].includes(e.code))
})
test('operator cancel can end a silent uncooperative peer without waiting for model progress',async t=>{
 const p=await setup(t,{cancelGraceMs:200})
 const started=Promise.withResolvers()
 const ended=assert.rejects(p.prompt('ignore-cancel',started.resolve));await started.promise
 await p.cancel();await ended;assert.equal(p.isAlive(),false)
})
