// Keep client-facing stdio alive when a local HTTP daemon loses its sessions.
// Only the authenticated daemon's explicit "unknown session" is recoverable.
// A timeout, transport error or auth failure cannot establish non-execution.
import {setTimeout as sleep} from 'node:timers/promises'

export class SessionGone extends Error {}

// The SDK resubscribes with GET after a stream ends, but gives up quickly
// while the daemon is down. Keep that single GET pending across restarts,
// including the very first GET after initialize. Never repeat an RPC.
export async function openInbox(connect, signal) {
  for (let delay = 500; ; delay = Math.min(delay * 2, 5000)) {
    signal?.throwIfAborted()
    try {
      return await connect()
    } catch (err) {
      if (!['ENOENT','ECONNREFUSED','ECONNRESET','EPIPE'].includes(err?.code)) throw err
      await sleep(delay, undefined, {signal})
    }
  }
}

const readTools = {
  kb: new Set(['kb_status','kb_list_topics','kb_read_topic','kb_search']),
  channel: new Set(['list_channels']),
}
function safeRead(role, m) {
  return m.method === 'ping' || m.method === 'tools/list' ||
    (m.method === 'tools/call' && readTools[role].has(m.params?.name))
}

export function sessionRelay(role, create, forward) {
  let current = create()
  let inFlight = new Set()
  let initial, renewing, stopped = false
  current.onmessage = forward

  async function dispatch(m) {
    const batch = inFlight
    const request = current.send(m)
    batch.add(request)
    try { await request } finally { batch.delete(request) }
  }

  async function replace(old) {
    const next = create()
    let timer
    try {
      await next.start()
      // SDK send() can resolve before the initialize response (SSE).
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Error('initialize timed out')), 6000)
        next.onmessage = m => {
          if (m.id !== initial.id || m.method) return
          if (m.result && next.sessionId) resolve()
          else reject(Error('initialize rejected'))
        }
        next.send(initial).catch(reject)
      })
      next.onmessage = forward
      await next.send({jsonrpc:'2.0', method:'notifications/initialized'})
      if (stopped) throw Error('closed')
    } catch (err) {
      await next.close().catch(()=>{})
      throw err
    } finally {
      clearTimeout(timer)
    }
    // close() aborts every outstanding HTTP request. Let each concurrent
    // caller see its own response before retiring the old transport; never
    // infer that a write was rejected from a sibling's 404.
    const retiring = inFlight
    inFlight = new Set()
    current = next
    void Promise.allSettled(retiring).then(()=>old.close()).catch(()=>{})
  }

  async function send(m) {
    if (renewing) await renewing
    if (stopped) throw Error('closed')
    if (m.method === 'initialize' && !initial) initial = m
    const target = current
    try {
      await dispatch(m)
    } catch (err) {
      if (!(err instanceof SessionGone) || !initial || stopped || !target.sessionId ||
          m.method === 'initialize') throw err
      if (target === current) renewing ??= replace(target).finally(()=>{ renewing = null })
      if (renewing) await renewing
      if (!safeRead(role,m) || stopped) throw err
      await dispatch(m) // one attempt only, no recursive recovery
    }
  }
  return {
    send,
    start: () => current.start(),
    async close() {
      stopped = true
      if (current.sessionId) await current.terminateSession().catch(()=>{})
      await current.close()
    },
  }
}
