import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createServer} from 'node:http'
import {setTimeout as delay} from 'node:timers/promises'
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {callHost} from '../../channels/core/src/antigravity-target.ts'

test('actual tmux/Unix socket: long tool-only turn, live controls, exact restoration, no replay', {timeout:250000,skip:process.env.KA_TEST_SANDBOX!=='1'},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'pane-smoke-')), state=join(dir,'state'),profile=join(dir,'profile'),work=join(dir,'work'),ka=join(dir,'ka')
 const mux=(...a:string[])=>execFileSync('tmux',['-S',join(dir,'tmux.sock'),...a],{encoding:'utf8',stdio:['ignore','pipe','pipe']})
 const screen=()=>mux('capture-pane','-p','-J','-t','test:0','-S','-300')
 const type=(s:string,enter=true)=>{mux('send-keys','-t','test:0','-l',s);if(enter)mux('send-keys','-t','test:0','Enter')}
 const socket=join(state,'antigravity/main.sock')
 async function get(path:string,gen:string,body?:any){
   const r=await callHost(socket,path,gen,body);let b='';for await(const part of r)b+=part;return b.trim().split('\n').map(l=>JSON.parse(l))
 }
 const status=async()=>(await get('/status',''))[0]
 const wait=async(fn:()=>any)=>{for(let i=0;i<140;i++){try{if(await fn())return}catch{}await delay(90)}assert.fail('expected state not reached')}
 const submitted=async()=> (await readFile(join(work,'submitted.jsonl'),'utf8')).trim().split('\n').map(s=>JSON.parse(s))
 const registrar=createServer((req,res)=>{req.resume();res.end('{}')});await new Promise<void>(r=>registrar.listen(0,'127.0.0.1',r))
 try{
   await Promise.all([mkdir(join(profile,'.gemini/antigravity-cli'),{recursive:true,mode:0o700}),mkdir(work),mkdir(ka)])
   await writeFile(join(profile,'.gemini/antigravity-cli/settings.json'),'{"useG1Credits":false}')
   await writeFile(join(profile,'.plan-attested'),'{"class":"Pro","source":"official CLI statusLine.plan_tier"}')
   const fake=fileURLToPath(new URL('../../labs/antigravity-acp/test/fake-acp.mjs',import.meta.url))
   const bin=join(dir,'peer');await writeFile(bin,'#!/bin/sh\nexec '+process.execPath+' '+fake+' workbench\n',{mode:0o700})
   const host=fileURLToPath(new URL('../../workshop/ops/runtimes/antigravity/host.mjs',import.meta.url))
   mux('new-session','-d','-x','100','-y','30','-s','test','env','KA_HOME='+ka,'KA_STATE_DIR='+state,'KA_AGY_PROFILE='+profile,'KA_AGY_BIN='+bin,'KA_CHANNEL_PORT='+(registrar.address() as any).port,process.execPath,host,'main',work,'--model','gemini-b')
   await wait(async()=>(await status()).alive);const initial=await status(),gen=initial.generation
   const remote=(content:string)=>get('/turn',gen,{content})
   const holding=remote('wait')
   await wait(()=>screen().includes('[channel] wait'))
   type('queued-first');await wait(()=>screen().includes('[queued]'))
   const during=remote('waiting-from-channel')
   await wait(async()=>(await status()).queued===2)
   type('/queue');await wait(()=>screen().includes('Waiting: pane, channel'))
   type('/interrupt changed-plan')
   assert.equal((await holding).at(-1).kind,'error')
   assert.equal((await during).at(-1).text,'Response: waiting-from-channel')
   await wait(()=>screen().includes('Response: changed-plan'))
   assert.deepEqual((await submitted()).map(r=>r.text),['wait','changed-plan','queued-first','waiting-from-channel'])
   type('/view private');await wait(()=>screen().includes('Private view'))
   assert.equal((await remote('sensitive-output')).at(-1).text,'Response: sensitive-output');assert.ok(!screen().includes('sensitive-output'))
   type('/view full');await wait(()=>screen().includes('Conversation visible'))
   assert.equal((await remote('crash-once')).at(-1).kind,'error')
   await wait(async()=>(await status()).alive)
   assert.equal((await remote('after-recovery')).at(-1).text,'Response: after-recovery')
   const recovered=await status();assert.deepEqual([recovered.id,recovered.generation,recovered.model],[initial.id,gen,'gemini-b'])
   const hung=remote('ignore-cancel');await wait(()=>screen().includes('[channel] ignore-cancel'))
   type('must-not-submit');type('/drop');await wait(()=>screen().includes('Removed waiting pane inputs'))
   type('/status');await wait(()=>screen().includes('"source":"channel"'))
   mux('send-keys','-t','test:0','C-c');assert.equal((await hung).at(-1).kind,'error')
   await wait(async()=>(await status()).alive)
   assert.equal((await remote('protocol-glitch')).at(-1).kind,'error')
   await wait(async()=>(await status()).alive)
   assert.equal((await submitted()).some(r=>r.text==='must-not-submit'),false)
   assert.ok(!screen().includes('PRIVATE_PROVIDER_ERROR'))
   // After one tool event the peer sends NOTHING for 185s, longer than the
   // channel's 180s dead-socket check. Only transport heartbeats keep it open.
   assert.equal((await status()).turn_timeout_policy,'none')
   const long=remote('long-silent');await wait(()=>screen().includes('[tool] read'))
   type('draft-survives',false);await delay(5200);mux('send-keys','-t','test:0','Enter')
   const events=await long;assert.deepEqual(events.map(e=>e.kind),['start','delta','final'])
   assert.equal(events.at(-1).text,'long turn finished')
   await wait(()=>screen().includes('Response: draft-survives'))
   assert.ok(!screen().includes('PRIVATE_TOOL_ARGS'));const calls=await submitted()
   assert.equal(calls.filter(r=>r.text==='crash-once').length,1);assert.ok(calls.every(r=>r.id===initial.id))
 }finally{try{mux('kill-server')}catch{}registrar.closeAllConnections();registrar.close();await rm(dir,{recursive:true,force:true})}
})
