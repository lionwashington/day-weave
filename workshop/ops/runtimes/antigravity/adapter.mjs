// Workshop-owned official ACP subprocess. No provider credentials inherited.
import {geminiSelection, selectGeminiModel} from './model-selection.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { open, readFile, realpath, rename, writeFile, lstat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
const local=createRequire(import.meta.url),lockhash=createHash('sha256').update(readFileSync(new URL('./package-lock.json',import.meta.url))).digest('hex')
const installed=process.env.KA_HOME&&join(process.env.KA_HOME,'lib','antigravity-acp',lockhash,'package.json')
let sdkPath
try{sdkPath=local.resolve('@agentclientprotocol/sdk')}catch(e){if(!installed)throw e;sdkPath=createRequire(installed).resolve('@agentclientprotocol/sdk')}
const {ClientSideConnection,ndJsonStream,PROTOCOL_VERSION}=await import(pathToFileURL(sdkPath).href)

const fail = code => Object.assign(new Error(code), { code })
const within = (root, path) => { const r = relative(root, path); return !r || (!r.startsWith('../') && r !== '..' && !isAbsolute(r)) }
// ACP can stay completely silent while the provider buffers a large tool call.
// Report silence early; do not mistake the advisory threshold for a dead peer.
export const turnTiming=Object.freeze({warnMs:5*60_000,idleMs:30*60_000,maxTurnMs:2*60*60_000})
export async function connect({ binary, args, permissions='review', cwd, home, deadline = 30000, idleMs=turnTiming.idleMs, warnMs=turnTiming.warnMs, maxTurnMs=turnTiming.maxTurnMs, cancelGraceMs=5000, approveOnce, mcpServers = [], onToolEvent, onQuiet }) {
  if (![binary, cwd, home].every(isAbsolute)) throw fail('absolute_paths_required')
  cwd = await realpath(cwd); home = await realpath(home)
  if (within(cwd, home) || within(home, cwd)) throw fail('workspace_profile_overlap')
  const normal=permissions==='codex', owner=normal?process.env.HOME:home
  if(!isAbsolute(owner||''))throw fail('absolute_paths_required')
  const gemini=join(home,'.gemini')
  // Personal subscription remains the only provider. Never forward the parent
  // environment (API keys, ADC, service tokens). ACP still grants per turn.
  const proc = spawn(binary,args??(normal?['acp','--gemini-dir',gemini,'--disable-telemetry']:['acp','--sandbox']),{
    cwd,detached:process.platform!=='win32',stdio:['pipe','pipe','ignore'],env:{
      HOME:owner,GEMINI_HOME:gemini,PATH:normal?process.env.PATH:'/usr/bin:/bin',LANG:'C.UTF-8',
      XDG_CONFIG_HOME:join(owner,'.config'),XDG_STATE_HOME:join(owner,'.local/state') } })
  let sessionId, active, options = [], stopped = false, approvalEpoch = 0
  const exited = new Promise(resolve => { proc.once('error', resolve); proc.once('close', resolve) })
  let progress, cancelTimer, lastActivity=0, quiet=false
  const terminate = () => {
    if(stopped)return
    stopped=true;proc.stdin.destroy()
    if(proc.pid&&proc.exitCode===null&&proc.signalCode===null){
      try{if(process.platform!=='win32')process.kill(-proc.pid,'SIGKILL');else proc.kill('SIGKILL')}catch(e){if(e.code!=='ESRCH')throw e}
    }
  }
  const conn = new ClientSideConnection(() => ({
    // No production tools or automatic approval. Do not implement host fs/terminal capabilities.
    async requestPermission({sessionId:id,toolCall,options:choices}) {
      const no={outcome:{outcome:'cancelled'}}, current=active, epoch=approvalEpoch
      if (!approveOnce || !current || id!==sessionId || !toolCall?.toolCallId || toolCall.toolCallId.startsWith('interaction_')) return no
      progress?.()
      const single=choices.filter(o=>o.kind==='allow_once')
      if(!single.length) return no
      let timer
      try {
        const picked=await Promise.race([Promise.resolve().then(()=>approveOnce({sessionId:id,toolCall,choices:single})),
          new Promise(resolve=>{timer=setTimeout(()=>resolve(null),deadline)})])
        return !stopped && epoch===approvalEpoch && active===current && single.some(o=>o.optionId===picked)
          ? {outcome:{outcome:'selected',optionId:picked}} : no
      } catch {return no} finally {clearTimeout(timer)}
    },
    async sessionUpdate({sessionId: id, update: u}) {
      if (id !== sessionId) return // includes history replays during load
      if(active && (['tool_call','tool_call_update','plan'].includes(u.sessionUpdate)||
         (['agent_message_chunk','agent_thought_chunk'].includes(u.sessionUpdate)&&u.content?.text)))progress?.()
      if (u.sessionUpdate === 'config_option_update') options = u.configOptions
      if(active && onToolEvent && (u.sessionUpdate==='tool_call' || u.sessionUpdate==='tool_call_update'))onToolEvent(u)
      if (active && u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') active(u.content.text)
    },
  }), ndJsonStream(Writable.toWeb(proc.stdin), Readable.toWeb(proc.stdout)))
  async function rpc(fn, ms = deadline, turn=false) {
    if (stopped) throw fail('runtime_stopped')
    let timer, idle, warning, onExit
    if (proc.exitCode!==null || proc.signalCode!==null) throw fail('runtime_exited')
    try { return await Promise.race([fn(), new Promise((_, reject)=>{
      onExit=()=>reject(fail('runtime_exited')); proc.once('error',onExit); proc.once('close',onExit)
    }),
      new Promise((_, reject) => {
        const expire=why=>{reject(fail(why));terminate()}
        timer=setTimeout(()=>expire(turn?'turn_limit':'deadline_exceeded'),ms)
        if(turn){
          progress=()=>{
            lastActivity=Date.now();quiet=false
            clearTimeout(idle);clearTimeout(warning)
            if(warnMs>0 && warnMs<idleMs)warning=setTimeout(()=>{quiet=true;onQuiet?.()},warnMs)
            idle=setTimeout(()=>expire('turn_stalled'),idleMs)
          };progress()
        }
      })]) }
    catch (e) {
      if (e?.code === -32000) throw fail('authentication_required')
      if (['deadline_exceeded','runtime_exited','turn_limit','turn_stalled'].includes(e?.code)) throw e
      throw fail('acp_request_failed') // raw provider message can include private data
    } finally { clearTimeout(timer);clearTimeout(idle);clearTimeout(warning);if(turn){progress=undefined;lastActivity=0;quiet=false} if(onExit){proc.off('close',onExit);proc.off('error',onExit)} }
  }
  try {
    const init = await rpc(() => conn.initialize({protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {}, clientInfo: {name:'day-weave-workshop',version:'0.1'}}))
    if (init.protocolVersion !== 1 || init.agentInfo?.name !== 'Antigravity ACP Server') throw fail('wrong_runtime')
    const authMethods = (init.authMethods ?? []).map(x=>x.id)
    if (!authMethods.includes('oauth-personal')) throw fail('personal_oauth_unavailable')
    const features = {protocol:init.protocolVersion, name:init.agentInfo.name, loadSession:!!init.agentCapabilities?.loadSession,
      image:!!init.agentCapabilities?.promptCapabilities?.image, personalOAuth:true}
    let selectedOption
    return { features, cwd, isAlive:()=>!stopped && proc.exitCode===null && proc.signalCode===null,
      progressStatus:()=>({quiet,native_idle_s:lastActivity?Math.floor((Date.now()-lastActivity)/1000):null}),
      advertisedGemini() {
        const {choices,current}=geminiSelection(options);return {choices,current}
      },
      async open(id) {
        if (sessionId) throw fail('session_already_open')
        if (id && !features.loadSession) throw fail('exact_resume_unavailable')
        const params={cwd,mcpServers:structuredClone(mcpServers)}
        const info = id ? await rpc(()=>conn.loadSession({...params,sessionId:id})) : await rpc(()=>conn.newSession(params))
        sessionId = id || info.sessionId
        if (!sessionId || (id && info.sessionId && info.sessionId !== id)) throw fail('session_mismatch')
        options = info.configOptions ?? []
        return sessionId
      },
      async model(value) {
        if (!sessionId || active) throw fail('not_idle')
        selectedOption=undefined
        const s=await selectGeminiModel(options,value,p=>rpc(()=>conn.setSessionConfigOption({sessionId,...p})))
        options=s.options;selectedOption={id:geminiSelection(options).configId,value:s.model};return s.model
      },
      async prompt(text, emit=()=>{}) {
        if (!sessionId || !selectedOption || !options.some(o=>o.id===selectedOption.id && o.currentValue===selectedOption.value)) throw fail('model_not_confirmed')
        if (active) throw fail('busy')
        let output=''
        active=t=>{output+=t;emit(t)}
        try {
          const r = await rpc(()=>conn.prompt({sessionId,prompt:Array.isArray(text)?text:[{type:'text',text}]}),maxTurnMs,true)
          if (r.stopReason!=='end_turn') throw fail(r.stopReason==='cancelled'?'cancelled':'incomplete_turn')
          return output
        } finally { active=null;clearTimeout(cancelTimer) }
      },
      async cancel() {
        if(!active)return false
        const turn=active;approvalEpoch++;clearTimeout(cancelTimer)
        cancelTimer=setTimeout(()=>{if(active===turn)terminate()},cancelGraceMs)
        await rpc(()=>conn.cancel({sessionId}));return true
      },
      async close() { terminate(); await exited },
    }
  } catch(e) { terminate(); await exited; throw e }
}

export async function withMate({stateRoot, mate, cwd}, fn) {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(mate)) throw fail('bad_mate')
  const root=await realpath(stateRoot), work=await realpath(cwd)
  if (within(work,root) || within(root,work)) throw fail('workspace_state_overlap')
  const st=await lstat(root)
  if(st.uid!==process.getuid() || (st.mode & 0o077)) throw fail('private_state_required')
  const prefix=join(root,mate+'.antigravity'), lock=prefix+'.lock', file=prefix+'.json'
  // Never unlink/replace this inode. flock follows the open file description:
  // the short-lived Python helper locks the *parent's* fd, and SIGKILL releases
  // it in the kernel. No helper daemon, PID-file race or stale-lock timeout.
  let handle
  try {handle=await open(lock,constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_CREAT|constants.O_RDWR,0o600)}
  catch(e){if(e.code==='EISDIR')throw fail('mate_locked');throw e} // old live host: never take over its directory
  try {
    const ls=await handle.stat()
    if(!ls.isFile()||ls.nlink!==1||ls.uid!==process.getuid()||(ls.mode&0o077))throw fail('unsafe_mate_lock')
    const script='import fcntl,sys\ntry: fcntl.flock(3,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(42)'
    const r=spawnSync('python3',['-I','-c',script],{stdio:['ignore','ignore','ignore',handle.fd],env:{PATH:'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin'},timeout:4000})
    if(r.status===42)throw fail('mate_locked')
    if(r.error||r.status!==0)throw fail('mate_lock_unavailable')
    let saved
    try {saved=JSON.parse(await readFile(file,'utf8'))} catch(e) {if(e.code!=='ENOENT') throw fail('invalid_binding')}
    if(saved!==undefined && (!saved || saved.v!==1 || saved.mate!==mate || saved.cwd!==work || saved.runtime!=='antigravity' || typeof saved.id!=='string' || !saved.id)) throw fail('binding_mismatch')
    return await fn(saved?.id, async id=>{
      if(typeof id!=='string' || !id || (saved && id!==saved.id)) throw fail('binding_mismatch')
      if(saved) return
      const obj={v:1,mate,cwd:work,runtime:'antigravity',id}
      const tmp=file+'.'+randomUUID(); await writeFile(tmp,JSON.stringify(obj)+'\n',{mode:0o600,flag:'wx'})
      await rename(tmp,file); saved=obj
    })
  } finally {await handle.close()}
}
