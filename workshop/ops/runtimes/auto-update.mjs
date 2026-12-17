import {spawnSync} from 'node:child_process'
import {closeSync, constants, fstatSync, openSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {compareVersions} from './versions.mjs'

const ttl = 12 * 60 * 60 * 1000
function stable(version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(version))
    throw Error('invalid_version')
  return version
}
function save(path, value) {
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(value) + '\n', {flag:'wx', mode:0o600})
  renameSync(tmp, path)
}
function read(path) {
  try {
    const value = JSON.parse(readFileSync(path,'utf8'))
    if (!value || typeof value !== 'object') throw Error('invalid_state')
    return value
  } catch (e) {
    if (e.code !== 'ENOENT') throw Error('invalid_state')
  }
}

function receiptPath(dir,runtime) {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(runtime)) throw Error('invalid_runtime')
  return join(dir,runtime+'.json')
}

export async function checkRelease(dir, runtime, latest, now = Date.now()) {
  const receipt = {version:stable(await latest()), checkedAt:now}
  mkdirSync(dir, {recursive:true, mode:0o700})
  save(receiptPath(dir,runtime), receipt)
  return receipt
}

async function plan(dir, host, pane, now) {
  const {runtime} = pane
  const installed = stable(await host.version(pane))
  const receipt = read(receiptPath(dir,runtime))
  if (receipt) {
    stable(receipt.version)
    if (!Number.isSafeInteger(receipt.checkedAt) || receipt.checkedAt<0) throw Error('invalid_receipt')
  }
  const fresh = !!receipt && now >= receipt.checkedAt && now - receipt.checkedAt <= ttl
  const target = fresh && compareVersions(receipt.version,installed)>0 ? receipt.version : installed
  return {runtime,installed,target,fresh}
}

// An unattended tick must never break another worker's lock, even after a
// crash. Recovery is a separate operation and never initiates an upgrade.
function acquire(dir, recover) {
  mkdirSync(dir, {recursive:true, mode:0o700})
  const path = join(dir,'controller.json')
  // Lock the inherited open file description, like the ACP mate lock.
  // Two recovery commands must not both reclaim a stale controller file.
  const fd=openSync(join(dir,'worker.lock'),constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_CREAT|constants.O_RDWR,0o600)
  try {
    const st=fstatSync(fd)
    if (!st.isFile() || st.nlink!==1 || st.uid!==process.getuid() || (st.mode&0o077)) throw Error('unsafe_lock')
    const script='import fcntl,sys\ntry: fcntl.flock(3,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(42)'
    const r=spawnSync('python3',['-I','-c',script],{stdio:['ignore','ignore','ignore',fd],timeout:4000})
    if (r.status===42) throw Error('locked')
    if (r.status!==0) throw Error('lock_unavailable')
    if (read(path) && !recover) throw Error('locked')
    save(path,{pid:process.pid})
    return () => {try {unlinkSync(path)} finally {closeSync(fd)}}
  } catch (error) {closeSync(fd);throw error}
}

// Only a verified replacement waiting for Channel registration can issue
// this receipt. A crash or an arbitrary verification error is not a receipt.
export class VerificationUnavailable extends Error {
  constructor(reason, live, attempts) {
    super(reason)
    this.replacement = {pid:live.pid, peerInstance:live.peerInstance}
    this.attempts = attempts
  }
}

// Both registration and the last read before queue handoff are repeatable.
// They share one monotonic deadline and failure budget. Never retry a write.
export async function verifyChannel(live, {status, validate, preflight, now=()=>performance.now(), sleep=delay}) {
  const deadline=now()+10000
  const remaining=()=>Math.floor(deadline-now())
  let failures=0, attempts=0, confirming=false
  while (attempts<40 && remaining()>0) {
    // After a transient disconnect, reconfirm the local process too.
    if (confirming) await preflight()
    const timeout=Math.min(2500,remaining())
    if (timeout<=0) break
    attempts++
    let state
    try {state=await status(timeout)}
    catch (error) {
      if (error.message!=='channel_unavailable') throw error
      if (++failures===3) throw new VerificationUnavailable('channel_unavailable',live,attempts)
    }
    if (state!==undefined) {
      validate(state)
      // A late success is possible if the event loop delayed the abort.
      if (now()>=deadline) break
      if (state.alive) {
        if (!preflight || confirming) return
        confirming=true
        continue
      }
    }
    const backoff=Math.min(250,remaining())
    if (backoff<=0 || attempts===40) break
    await sleep(backoff)
  }
  throw new VerificationUnavailable('registration_timeout',live,attempts)
}

export async function runUpgrade({dir, host, runtime, execute=false, recover=false, now=Date.now()}) {
  if (recover && !execute) throw Error('execute_required')
  const unlock = execute ? acquire(dir,recover) : undefined
  const journal = join(dir,'pending.json')
  async function finish(pane,target,retry) {
    // Consume the one retry before inspecting anything. A second failure
    // (or a lost release reply) requires explicit operator recovery.
    save(journal,{phase:'verify',pane,target})
    const start = performance.now()
    try {
      await host.verify(pane,target,{retry})
    } catch (error) {
      if (!retry && error instanceof VerificationUnavailable) {
        save(journal,{phase:'verify',pane,target,retry:error.replacement})
        error.retryScheduled = true
      }
      error.phase = 'verify'
      error.elapsedMs = Math.round(performance.now()-start)
      throw error
    }
    save(journal,{phase:'release',pane,target})
    await host.release(pane)
    unlinkSync(journal)
  }
  try {
    const pending = read(journal)
    if (recover) {
      if (pending) {
        if (runtime && pending.pane.runtime!==runtime) throw Error('runtime_mismatch')
        // Once an operator intervenes, a timer must not pick up an earlier
        // retry receipt if the manual reconciliation itself fails.
        if (pending.retry) save(journal,{...pending,retry:undefined})
        await host.recover(pending.pane, pending.phase, stable(pending.target), pending.installer)
        unlinkSync(journal)
      }
      return {recovered:!!pending}
    }
    if (pending) {
      const {phase,pane,target,retry} = pending
      if (!execute || phase!=='verify' || !pane?.holdId || !/^[1-9]\d*$/.test(retry?.pid) ||
          (runtime && pane.runtime!==runtime)) throw Error('recovery_required')
      await finish(pane,stable(target),retry)
      return {recovered:true}
    }

    // Plan the entire pass before any hold; keep private executable paths
    // out of the result. Do not group the restart order by provider.
    const installations = new Map(), queue = []
    const result = {plans:[], candidates:[], completed:[], deferred:[]}
    for (const pane of await host.list(runtime)) {
      if (runtime && pane.runtime!==runtime) continue
      if (pane.deferred) {result.deferred.push(pane.name); continue}
      const key = JSON.stringify([pane.runtime,pane.installation])
      if (!installations.has(key)) {
        const entry = await plan(dir,host,pane,now)
        installations.set(key,entry)
        result.plans.push(entry)
      }
      const group = installations.get(key)
      if (compareVersions(stable(pane.version),group.target)>=0) continue
      result.candidates.push(pane.name)
      queue.push({candidate:pane,group})
    }
    if (!execute) return result

    for (const {candidate,group} of queue) {
      const {target,installed} = group
      let pane
      try {pane = await host.source(candidate)}
      catch (error) {
        // An older Channel cannot acquire an owned hold. Nothing changed, so
        // installing the compatible daemon is sufficient to retry the pass.
        if (error.message === 'channel_update_required') throw error
        save(journal,{phase:'inspect',pane:candidate,target})
        throw error
      }
      const record = (phase, installer) => save(journal,{phase,pane,target,installer})
      if (!pane) {result.deferred.push(candidate.name); continue}
      record('hold')
      if (!await host.hold(pane)) {
        unlinkSync(journal)
        result.deferred.push(pane.name)
        continue
      }
      try {
        if (installed !== target) {
          record('install')
          if (stable(await host.version(pane)) !== installed) throw Error('version_changed')
          await host.install(pane,pid => record('install',pid))
          const actual = stable(await host.version(pane))
          if (actual !== target) throw Error('version_mismatch')
          group.installed = actual
        }
      } catch (error) {
        // No stop was attempted. Return the still-verified old mate to service
        // but keep the failure record; don't run another installer on a timer.
        await host.release(pane)
        throw error
      }
      record('reload')
      await host.reload(pane,target)
      await finish(pane,target)
      result.completed.push(pane.name)
    }
    return result
  } finally {unlock?.()}
}
