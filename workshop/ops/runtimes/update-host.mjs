// Workshop-specific adapter. No pane content, installer output or Channel
// response body is forwarded to cron. The worker never sends TUI keystrokes.
import { localFetch } from '../../../shared/ops/local-auth.mjs'
import {execFileSync, spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync, realpathSync} from 'node:fs'
import {join} from 'node:path'
import {checkRelease, runUpgrade, verifyChannel} from './auto-update.mjs'

import * as codex from './codex/update.mjs'
import * as antigravity from './antigravity/update.mjs'

const providers = new Map(Object.entries({codex,antigravity}))
const env = process.env
const dir = join(env.KA_STATE_DIR,'workshop-updates')
const enabled = runtime => existsSync(join(env.KA_CONFIG_DIR,runtime+'-auto-update'))
function run(file,args,timeout=5000) {
  return execFileSync(file,args,{timeout,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
}

function launch(binary,started,extra={}) {
  return new Promise((resolve,reject)=>{
    const child = spawn(binary,['update'],{stdio:'ignore',env:{...env,...extra}})
    const timer = setTimeout(()=>{
      child.unref()
      reject(Error('installer_timeout'))
    },300000)
    child.once('error',()=>{clearTimeout(timer); reject(Error('installer_failed'))})
    child.once('exit',code=>{clearTimeout(timer); code===0 ? resolve() : reject(Error('installer_failed'))})
    if (child.pid) started(child.pid)
  })
}

function workshop(session,port,tmuxBin,binary,rows,execute) {
  if (!/^\d+$/.test(port) || !session || rows.length % 4) throw Error('invalid_config')
  const adapters = new Map(Array.from(providers,([key,m])=>[key,m.adapter({env,run,launch,binary})]))
  const adapter=p=>{
    if (!adapters.has(p.runtime)) throw Error('unsupported_runtime')
    return adapters.get(p.runtime)
  }
  const entries = new Map()
  for (let i=0;i<rows.length;i+=4) {
    const [name,channel,cwd,peer] = rows.slice(i,i+4)
    if (!/^[a-zA-Z0-9_-]+$/.test(name) || !/^[a-z0-9_-]+$/.test(channel) || entries.has(channel))
      throw Error('invalid_config')
    entries.set(channel,{name,channel,cwd,peer})
  }
  const tmux = (...args) => run(tmuxBin,args)
  const paused = p => ['pause-all','pause-mate-'+p.name].some(f=>existsSync(join(env.KA_STATE_DIR,'service-deployment',f)))
  const switching = p => existsSync(join(env.KA_STATE_DIR,'codex-app-servers',p.channel+'.session-switch.lock')) ||
    existsSync(join(env.KA_STATE_DIR,'mate-runtimes',p.name+'.lock'))
  function panes() {
    const fmt = '#{pane_id}|#{@ka_channel}|#{pane_pid}|#{@ka_runtime}|#{@ka_codex_version}|#{pane_dead}|#{@ka_codex_tui_state}|#{pane_input_off}'
    const found = new Map()
    for (const line of tmux('list-panes','-s','-t','='+session+':','-F',fmt).split('\n')) {
      const [id,channel,pid,runtime,pinned,dead,state,disabled] = line.split('|')
      const entry = entries.get(channel)
      if (!entry || dead==='1' || paused(entry)) continue
      if (found.has(channel)) throw Error('duplicate_pane')
      found.set(channel,{...entry,id,pid,runtime,pinned,state,disabled})
    }
    return Array.from(entries.keys(),k=>found.get(k)).filter(p=>p && adapters.has(p.runtime))
  }
  async function list(runtime) {
    const items=[]
    for (const p of panes()) {
      if ((runtime && p.runtime!==runtime) || (execute && !enabled(p.runtime))) continue
      if (switching(p) || p.id===env.TMUX_PANE || p.disabled!=='0') items.push({...p,deferred:true})
      else items.push({...p,...await adapter(p).discover(p)})
    }
    return items
  }
  async function current(p,version,pid) {
    const live = panes().find(item=>item.channel===p.channel)
    if (!live || live.runtime!==p.runtime || live.name!==p.name || live.id!==p.id || !/^%\d+$/.test(p.id) ||
        (pid && live.pid!==pid) || switching(p) || realpathSync(live.cwd)!==p.cwd) throw Error('identity_changed')
    const evidence=await adapter(p).inspect(p,live)
    if (version && evidence.version!==version) throw Error('version_changed')
    return {...live,...evidence}
  }
  async function api(p,action,timeout=10000) {
    // Synchronous respawn/readiness probes can outlive Channel's HTTP idle
    // timeout while the local event loop cannot retire the pooled socket.
    const payload = {action,cwd:p.cwd,thread_id:p.threadId,hold_id:p.holdId,next_runtime:action!=='status'?adapter(p).nextRuntime:undefined}
    const signal=AbortSignal.timeout(timeout)
    let res, body
    try {
      res = await localFetch('channel', 'http://127.0.0.1:'+port+'/api/runtimes/active/'+p.channel+'/session-switch', {
        method:'POST', redirect:'error', signal,
        headers:{'content-type':'application/json',connection:'close'}, body:JSON.stringify(payload),
      })
      body = await res.json()
    } catch (error) {
      if (signal.aborted || error.name==='TimeoutError' ||
          ['UND_ERR_SOCKET','ECONNRESET','ECONNREFUSED','EPIPE','ETIMEDOUT'].includes(error.cause?.code))
        throw Error('channel_unavailable')
      throw Error('channel_invalid_response')
    }
    if (action==='begin' && res.status===409 && ['mate is busy','mate is not idle','mate is offline or busy',
      'current thread has not persisted; complete its first turn before rotating'].includes(body?.error)) return null
    if (!res.ok || !body?.ok || !body.result) throw Error('channel_refused')
    return body.result
  }
  function identity(p,s) {
    if (!s.alive || s.runtime!==p.runtime || s.threadId!==p.threadId || s.cwd!==p.cwd) throw Error('identity_changed')
    if (s.held && (!p.holdId || !s.owned)) throw Error('ambiguous_hold')
    return s
  }
  async function holding(p) {
    const state=identity(p,await api(p,'status'))
    if (!state.held || state.draining) throw Error('hold_lost')
  }
  function input(p,enable) {
    if (tmux('display-message','-p','-t',p.id,'#{@ka_channel}')!==p.channel) throw Error('identity_changed')
    tmux('select-pane',enable?'-e':'-d','-t',p.id)
    if (tmux('display-message','-p','-t',p.id,'#{pane_input_off}')!==(enable?'0':'1')) throw Error('input_guard_failed')
  }
  async function source(p) {
    if (p.disabled!=='0' || switching(p) || p.id===env.TMUX_PANE) return null
    const status = await api(p,'status')
    if (!status.alive || status.held) return null
    if (!/^[\w-]{1,128}$/.test(status.threadId || '')) throw Error('invalid_thread')
    if (status.upgradeProtocol!==1) throw Error('channel_update_required')
    const pane = {...p,cwd:realpathSync(p.cwd),threadId:status.threadId,holdId:randomUUID()}
    identity(pane,status)
    await current(pane,p.version,p.pid)
    return pane
  }
  async function hold(p) {
    if ((await current(p,p.version,p.pid)).disabled!=='0') return false
    input(p,false)
    let result
    try {result = await api(p,'begin')}
    catch (error) {
      // Local input may have started a turn after discovery. A 409 by itself
      // can also mean a stale identity. Recheck both before deferring.
      const state=identity(p,await api(p,'status'))
      const live=await current(p,p.version,p.pid)
      if (state.held) {
        // Channel persisted our exact operation but the HTTP reply was lost.
        // No second begin, and never adopt a manual or another worker's hold.
        if (state.draining || live.disabled!=='1' || live.peerInstance!==p.peerInstance ||
            (p.runtime==='antigravity' && !live.frozen)) throw Error('hold_changed')
        return true
      }
      input(p,true)
      if (live.busy && !live.frozen) return false
      throw error
    }
    if (!result) {input(p,true); return false}
    if (!result.owned || result.threadId!==p.threadId || result.cwd!==p.cwd) throw Error('identity_changed')
    return true
  }
  function version(p) {return adapter(p).version(p)}
  function install(p,started) {
    if (!enabled(p.runtime)) throw Error('not_enabled')
    return adapter(p).install(p,started)
  }
  async function reload(p,target) {
    await holding(p)
    if (!enabled(p.runtime) || version(p)!==target || (await current(p,p.version,p.pid)).disabled!=='1')
      throw Error('restart_guard_failed')
    await adapter(p).reload(p)
    input(p,false)
  }
  let prepared
  async function verify(p,target,{recovery=false,retry}={}) {
    const before=panes().find(item=>item.channel===p.channel)
    if (!before || before.id!==p.id || before.runtime!==p.runtime) throw Error('pane_missing')
    if (retry && (before.pid!==retry.pid || before.disabled!=='1' || p.id===env.TMUX_PANE ||
        !enabled(p.runtime) || switching(p) || version(p)!==target)) throw Error('restart_guard_failed')
    // Codex needs time to start and register; the ACP host replies only once
    // it has finished opening the original session on the replacement child.
    await adapter(p).wait?.(p,target)
    const live=await current(p,target,before.pid)
    adapter(p).verify(p,target,live,recovery)
    if (!recovery && live.disabled!=='1') throw Error('input_guard_failed')
    if (retry && live.peerInstance!==retry.peerInstance) throw Error('identity_changed')
    await verifyChannel(live,{
      status:timeout=>api(p,'status',timeout),
      validate(state) {
        if (typeof state?.alive!=='boolean') throw Error('channel_invalid_response')
        if (!recovery && (state.held!==true || state.draining!==false)) throw Error('hold_lost')
        if (!recovery && state.owned!==true) throw Error('ambiguous_hold')
        if (state.alive) identity(p,state)
      },
      preflight:recovery ? undefined : async ()=>{
        const next=await current(p,target,live.pid)
        if (next.peerInstance!==live.peerInstance) throw Error('identity_changed')
        if (next.disabled!=='1') throw Error('input_guard_failed')
        adapter(p).verify(p,target,next,false)
      },
    })
    if (!recovery) prepared=p
    return live
  }
  async function release(p,expected=p) {
    // The verified path has already run its last read before the controller
    // recorded 'release'. Installer rollback and manual recovery still need it.
    if (prepared!==p) {
      const live=await current(p,expected.version,expected.pid)
      if (live.peerInstance!==expected.peerInstance) throw Error('identity_changed')
      await holding(p)
    }
    prepared=undefined
    let failure
    try { await api(p,'release') } catch (error) { failure=error }
    // Channel has durably accepted this queue. Its first turn may run for
    // hours; never wait for a model response or replay a lost release reply.
    const state=identity(p,await api(p,'status'))
    if (state.held && !state.draining) throw failure || Error('handoff_failed')
    input(p,true)
  }
  // Only an explicit operator recovery can reconcile a recreated Codex pane.
  // Do not rewrite the journal or adopt a different thread, hold or executable.
  async function recoverReplacement(p,live,target) {
    if (!p.holdId || !/^%\d+$/.test(p.id) || !/^[1-9]\d*$/.test(p.pid) ||
        live.id===env.TMUX_PANE || live.state!=='running' || !enabled('codex') ||
        live.pinned!==target || version(p)!==target ||
        tmux('list-panes','-a','-F','#{pane_id}').split('\n').includes(p.id))
      throw Error('identity_changed')
    try { process.kill(Number(p.pid),0); throw Error('identity_changed') }
    catch (error) { if (error.code!=='ESRCH') throw Error('identity_changed') }
    const next={...p,id:live.id}
    await current(next,target,live.pid)
    await holding(next)
    input(next,false)
    let releasing=false
    try {
      // Same readiness, pinned process, input and two Channel reads as a
      // normal verified retry. No install, respawn or automatic rebind.
      await verify(next,target,{retry:{pid:live.pid}})
      releasing=true
      await release(next)
    } finally {
      if (!releasing && live.disabled==='0' &&
          tmux('display-message','-p','-t',next.id,'#{pane_pid}')===live.pid) input(next,true)
    }
  }
  async function recover(p,phase,target,installer) {
    const live=panes().find(item=>item.name===p.name && item.channel===p.channel && item.runtime===p.runtime)
    if (!live) throw Error('identity_changed')
    if (phase==='inspect') {
      const found=await adapter(live).discover(live)
      if (found.deferred || !await source({...live,...found})) throw Error('inspection_failed')
      return
    }
    if (installer) {
      try {process.kill(installer,0); throw Error('installer_running')}
      catch (e) {if (e.code!=='ESRCH') throw Error('installer_running')}
    }
    if (!['hold','install','reload','verify','release'].includes(phase)) throw Error('invalid_state')
    if (phase==='verify' && p.runtime==='codex' && live.id!==p.id)
      return recoverReplacement(p,live,target)
    if (phase==='reload' && adapter(p).reconcile) {
      const s=await api(p,'status')
      if (!p.holdId || !s.owned || !s.held || s.draining || switching(p)) throw Error('hold_lost')
      await adapter(p).reconcile(p,live,target)
    }
    if (phase==='hold') {
      const original=await current(p,p.version,p.pid)
      if (original.peerInstance!==p.peerInstance) throw Error('identity_changed')
      const state=identity(p,await api(p,'status'))
      if (state.held && !state.draining) await release(p)
      else input(p,true)
      return
    }
    const {version}=await current(p)
    if (![p.version,target].includes(version)) throw Error('identity_changed')
    const verified=await verify(p,version,{recovery:true})
    const state=identity(p,await api(p,'status'))
    if (state.held && !state.draining) await release(p,verified)
    else input(p,true)
  }
  return {version,list,source,hold,install,reload,verify,release,recover}
}

const [action,filter,apply,recover,session,port,tmux,binary,...rows] = process.argv.slice(2)
try {
  if (filter && !providers.has(filter)) throw Error('unsupported_runtime')
  const selected=filter?[filter]:Array.from(providers.keys())
  if (action==='check') {
    const releases={}
    for (const name of selected) {
      try {releases[name]=await checkRelease(dir,name,providers.get(name).latest)}
      catch {releases[name]={error:'check_failed'};process.exitCode=1}
    }
    console.log(JSON.stringify(releases))
  } else if (action==='upgrade') {
    const execute=apply==='1'
    if (execute && recover!=='1' && !selected.some(enabled)) throw Error('not_enabled')
    const host=workshop(session,port,tmux,binary,rows,execute)
    console.log(JSON.stringify(await runUpgrade({dir,host,runtime:filter,execute,recover:recover==='1'})))
  } else throw Error('invalid_command')
} catch (error) {
  const code = /^[a-z]+(_[a-z]+)+$/.test(error.message) ? error.message : 'upgrade_failed'
  const details = error.phase==='verify' ? {phase:'verify',elapsed_ms:error.elapsedMs,
    attempts:error.attempts,retry_scheduled:!!error.retryScheduled} : {}
  console.error(JSON.stringify({error:code,recovery_required:existsSync(join(dir,'pending.json')),...details}))
  process.exitCode=1
}
