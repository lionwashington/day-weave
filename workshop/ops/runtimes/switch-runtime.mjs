import { localFetch } from '../../../shared/ops/local-auth.mjs'
import {mkdirSync,realpathSync,existsSync,readFileSync,renameSync,writeFileSync,unlinkSync,statSync,accessSync,constants} from 'node:fs'
import {join} from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'

const [verb,name,channel,work,current,dest,model,yaml,cli,port,dry,recover]=process.argv.slice(2)
if(![name,channel].every(s=>/^[a-z0-9_-]{1,64}$/.test(s))||!/^\d+$/.test(port))throw Error('invalid identity')
const cwd=realpathSync(work),root=join(process.env.KA_STATE_DIR,'mate-runtimes'),pref=join(root,name+'.json'),lock=join(root,name+'.lock'),
  journal=join(root,name+'.switch.json'),native=(r)=>r==='antigravity'?join(process.env.KA_STATE_DIR,'antigravity',channel+'.antigravity.json'):
    join(process.env.KA_STATE_DIR,'codex-app-servers',channel+'.session.json')
const load=f=>existsSync(f)?JSON.parse(readFileSync(f,'utf8')):null
const write=(f,o)=>{const t=f+'.'+randomUUID();writeFileSync(t,JSON.stringify(o)+'\n',{mode:0o600,flag:'wx'});renameSync(t,f)}
const digest=()=>createHash('sha256').update(readFileSync(yaml)).digest('hex')
async function api(action,thread_id,next_runtime){
  const r=await localFetch('channel', 'http://127.0.0.1:'+port+'/api/runtimes/active/'+channel+'/session-switch',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({action,cwd,thread_id,next_runtime}),signal:AbortSignal.timeout(10000)})
  const b=await r.json();if(!r.ok||!b.ok)throw Error(b.error||'channel unavailable');return b.result
}
async function cmd(verb){await new Promise((ok,no)=>{
  const child=spawn('bash',[cli,verb,name,'--skip-daemon'],{stdio:process.env.KA_ISOLATED_FIXTURE_TRACE==='1'?['ignore',2,2]:'ignore',timeout:150000})
  child.once('error',no);child.once('exit',c=>c===0?ok():no(Error(verb+' failed')))
})}
async function ready(runtime,expected,model){
  for(let i=0;i<180;i++){
    const s=await api('status'),binding=load(native(runtime))
    if(s.held&&s.alive&&s.runtime===runtime&&s.cwd===cwd&&s.threadId&&binding?.cwd===cwd&&
       s.threadId===(binding.threadId||binding.id)&&(!expected||s.threadId===expected)&&(!model||s.model===model))return s.threadId
    await new Promise(ok=>setTimeout(ok,250))
  }throw Error('target did not confirm identity')
}
async function release(id,runtime){
  await api('release',id,runtime)
  // "accepted" is not "drained": a real provider may still be editing files
  // while a synthetic provider has already emitted its terminal event.
  for(let i=0;i<600;i++){
    const s=await api('status')
    if(s.threadId!==id||s.runtime!==runtime||!s.alive)throw Error('release identity lost; recovery required')
    if(!s.held)return
    await new Promise(ok=>setTimeout(ok,250))
  }
  throw Error('queue still draining; use --recover, never resubmit messages')
}
async function main(){
  if(verb==='runtime-status')return {configured:current,...await api('status')}
  if(!['codex','antigravity'].includes(dest)||!['codex','antigravity'].includes(current)||
     (model&&(!/^[\w.:-]+$/.test(model)||(dest==='antigravity'&&!/^gemini[-.]/.test(model)))))throw Error('unsupported selection')
  if(dry==='1')return {dry_run:true,mate:name,current,target:dest,cwd,model:model||'configured default'}
  const old=await api('status')
  if(dest==='antigravity'&&recover!=='1'){accessSync(process.env.KA_AGY_BIN||'',constants.X_OK);if(!statSync(process.env.KA_AGY_PROFILE||'').isDirectory())throw Error('private subscription profile required')}
  mkdirSync(root,{recursive:true,mode:0o700})
  if((statSync(root).mode&0o077)||statSync(root).uid!==process.getuid())throw Error('private state required')
  if(recover==='1'&&existsSync(lock)){
    const {pid}=load(lock);if(!Number.isSafeInteger(pid)||pid<1)throw Error('invalid owner')
    try{process.kill(pid,0);throw Error('controller still running')}catch(e){if(e.code!=='ESRCH')throw e}
    unlinkSync(lock)
  }
  writeFileSync(lock,JSON.stringify({pid:process.pid}),{flag:'wx',mode:0o600})
  try{
    let tx=load(journal),prior=load(pref)
    const phase=p=>{tx.phase=p;write(journal,tx)}
    const pane=process.env.KA_SWITCH_PANE,tmux=(...args)=>execFileSync(process.env.TMUX_BIN||'tmux',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
    const unlockConsole=()=>{try{if(tx.inputWasEnabled && tmux('display-message','-p','-t',tx.pane,'#{@ka_channel}')===channel)tmux('select-pane','-e','-t',tx.pane)}catch{/* pane already stopped */}}
    const restore=()=>{if(tx.prior)write(pref,tx.prior);else if(existsSync(pref))unlinkSync(pref)}
    const rollback=async()=>{
      const s=await api('status')
      if(!s.held)throw Error('hold missing; inspect before recovery')
      await api('expect',null,tx.from)
      if(s.runtime!==tx.from||!s.alive){
        // If candidate has a pane but never registered, stop it before restoring source preference.
        try{await cmd('stop')}catch{if((await api('status')).alive)throw Error('candidate still active')}
        restore();await cmd('start')
      }else restore()
      const id=await ready(tx.from,tx.oldId);await release(id,tx.from);unlockConsole();phase('rolled-back')
    }
    if(recover==='1'){
      if(!tx||tx.cwd!==cwd||tx.name!==name||tx.config!==digest())throw Error('no matching transaction')
      if(tx.phase==='offline-preparing'){await api('select-offline',null,tx.to);write(pref,tx.next);phase('complete')}
      else if(tx.phase==='releasing'){if(old.held)await release(tx.newId,tx.to);else if(old.threadId!==tx.newId||old.runtime!==tx.to)throw Error('ambiguous route');phase('complete')}
      else if(tx.phase==='preparing'&&!old.held&&old.threadId===tx.oldId&&old.runtime===tx.from){unlockConsole();phase('rolled-back')}
      else if(!['complete','rolled-back'].includes(tx.phase))await rollback()
      return {recovered:true,phase:tx.phase}
    }
    if(tx&&!['complete','rolled-back'].includes(tx.phase))throw Error('unfinished switch; use --recover')
    if(!old.held&&!old.runtime&&!old.alive&&!pane){
      for(const f of [join(process.env.KA_STATE_DIR,'codex-app-servers',channel+'.instance.lock'),join(process.env.KA_STATE_DIR,'antigravity',channel+'.antigravity.lock')])
        if(existsSync(f))throw Error('offline mate still has a native owner')
      const cd=native('codex'),ag=native('antigravity')
      for(const f of [cd,ag])if(existsSync(f)&&load(f)?.cwd!==cwd)throw Error('offline binding cwd mismatch')
      if(!existsSync(cd)&&existsSync(cd.replace(/\.session\.json$/,'.thread')))throw Error('start old Codex once to verify previous thread before switching')
      const next={v:1,cwd,base:prior?.base||current,runtime:dest,models:{...prior?.models,...(model?{[dest]:model}:{})}}
      tx={v:1,name,cwd,from:current,to:dest,config:digest(),prior,next};phase('offline-preparing')
      if(!existsSync(cd)){mkdirSync(join(process.env.KA_STATE_DIR,'codex-app-servers'),{recursive:true,mode:0o700});write(cd,{schema_version:1,cwd,fresh:true})}
      await api('select-offline',null,dest);write(pref,next);phase('complete')
      return {configured:true,online:false,effective:'next_start',runtime:dest}
    }
    if(old.held||old.runtime!==current||!old.alive||old.cwd!==cwd)throw Error('source offline or identity mismatch')
    if(current===dest&&!model)return {unchanged:true,runtime:current}
    const binding=load(native(current))
    const owner=join(process.env.KA_STATE_DIR,'codex-app-servers',channel+'.thread')
    const pin=current==='codex'&&!binding&&existsSync(owner)&&readFileSync(owner,'utf8').trim()===old.threadId
    if(!pin&&(!binding||binding.cwd!==cwd||(binding.threadId||binding.id)!==old.threadId))throw Error('source session not pinned')
    const previous=load(native(dest))
    if(previous&&previous.cwd!==cwd)throw Error('target cwd changed')
    tx={v:1,name,cwd,config:digest(),from:current,to:dest,oldId:old.threadId,prior}
    if(!pane||!/^%\d+$/.test(pane)||tmux('display-message','-p','-t',pane,'#{@ka_channel}')!==channel)throw Error('source pane not verified')
    tx.pane=pane;tx.inputWasEnabled=tmux('display-message','-p','-t',pane,'#{pane_input_off}')!=='1'
    // The original YAML remains the authority for defaults/legacy args. The private override only records explicit switches.
    const next={v:1,cwd,base:prior?.base||current,runtime:dest,models:{...prior?.models,...(model?{[dest]:model}:{})}}
    phase('preparing')
    try{if(tx.inputWasEnabled)tmux('select-pane','-d','-t',pane);await api('begin',old.threadId,dest)}catch(e){
      const s=await api('status');if(!s.held){unlockConsole();phase('rolled-back')}throw e}
    try{
      phase('held')
      if(pin)write(native(current),{schema_version:1,cwd,threadId:old.threadId,fresh:false})
      await cmd('stop')
      if(digest()!==tx.config)throw Error('workshop configuration changed')
      if(dest==='codex'&&!previous){mkdirSync(join(process.env.KA_STATE_DIR,'codex-app-servers'),{recursive:true,mode:0o700});write(native(dest),{schema_version:1,cwd,fresh:true})}
      write(pref,next);phase('starting');await cmd('start')
      tx.newId=await ready(dest,previous?.id||previous?.threadId,model||null)
      if(digest()!==tx.config)throw Error('workshop configuration changed')
      phase('releasing');await release(tx.newId,dest);phase('complete')
      return {switched:true,mate:name,runtime:dest,session:tx.newId,same_workdir:true}
    }catch(e){if(tx.phase!=='releasing'){if(digest()===tx.config){try{await rollback()}catch(r){phase('recovery-required');throw Error(e.message+'; rollback: '+r.message)}}else phase('recovery-required')}throw e}
  }finally{unlinkSync(lock)}
}
try{console.log(JSON.stringify(await main()))}catch(e){console.error('switch-runtime:',String(e.message).slice(0,250));process.exitCode=1}
