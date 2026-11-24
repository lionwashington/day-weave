import test from 'node:test'
import assert from 'node:assert/strict'
import {connect} from '../workshop/ops/runtimes/antigravity/adapter.mjs'
import {mkdtemp,mkdir,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
const fake=fileURLToPath(new URL('../labs/antigravity-acp/test/fake-acp.mjs',import.meta.url))
async function setup(t,settings){
 const root=await mkdtemp(join(tmpdir(),'turn-watch-')),cwd=join(root,'work'),home=join(root,'home')
 await mkdir(cwd);await mkdir(home);let p=await connect({binary:process.execPath,args:[fake,'workbench'],cwd,home,deadline:900,...settings})
 t.after(async()=>{await p.close();await rm(root,{recursive:true,force:true})})
 await p.open();await p.model('gemini-b');return p
}
test('only real ACP activity renews idle timeout, tool-only working turn outlives idle',async t=>{
 const p=await setup(t,{idleMs:450,maxTurnMs:4000});assert.equal(await p.prompt('pulse'),'long turn finished')
})
test('silence and continuously active runaway have distinct finite limits',async t=>{
 for(const [input,idleMs,maxTurnMs,code] of [['silent',300,4000,'turn_stalled'],['pulse',850,500,'turn_limit']]){
  const p=await setup(t,{idleMs,maxTurnMs});await assert.rejects(p.prompt(input),{code});assert.equal(p.isAlive(),false)
 }
})
test('uncooperative cancellation is bounded; second turn is never run on suspect peer',async t=>{
 const p=await setup(t,{idleMs:5000,maxTurnMs:10000,cancelGraceMs:350})
 let resolve;const start=new Promise(r=>resolve=r)
 const ended=assert.rejects(p.prompt('ignore-cancel',resolve));await start;await p.cancel();await ended;assert.equal(p.isAlive(),false)
})
