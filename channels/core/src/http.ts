// HTTP server (express) — platform-independent. Extracted verbatim from
// telegram-channel/server.ts (R1b-2). Routes:
//   /mcp           — MCP Streamable HTTP transport. Unknown session-id: a consumer
//                    SSE reconnect carrying ?name is RE-ADOPTED (rebuilt, never 404'd —
//                    that's what keeps inbound alive across daemon restarts); any other
//                    unknown id (POST / no ?name) gets 404 so the tool client re-inits.
//   /api/status    — daemon health; platform-specific fields via platform.statusFields()
//   /api/shutdown  — graceful shutdown (loopback)
// createMcpServer is bound to the injected platform. The daemon's main() calls
// app.listen() (+ EADDRINUSE singleton) — kept platform-side so the listen/port
// lifecycle stays with the process owner.
import express from 'express'
import { installGate } from '../../../shared/ops/local-auth.mjs'
import { scopeMateRequest } from './local-mate-peer.ts'
import { randomUUID } from 'crypto'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { log } from './log.ts'
import { counters } from './counters.ts'
import { sanitizeChannelName } from './routing.ts'
import {
  PER_NAME_FIFO_CAP, byName, sessionsById, addSession, removeSession, channelNumberOf, type Session,
} from './sessions.ts'
import {
  CHANNEL_FRESH_MS, PROBE_GRACE_MS,
  probeEvictedTotal, probesSentTotal, probeFailuresTotal, probeReconnectTriggeredTotal,
} from './probe.ts'
import { createMcpServer } from './mcp.ts'
import type { Platform } from './platform.ts'
import type { CodexRuntimeManager } from './codex/runtime-manager.ts'
import { DeliveryFailure, runtimeFailureReason, runtimeTargetEntries, runtimeTargetOf, targetNames } from './targets.ts'
import { SwitchBuffer } from './codex/switch-buffer.ts'
import { inboxHealth } from './copyparty.ts'
import { transfers } from './transfer.ts'

export function createHttpApp(platform: Platform, runtimeManager?: CodexRuntimeManager) {
  const app = express()
  app.locals.privateSocket = installGate(app, 'channel')
  // A successful POST initialize does not mean the client can receive
  // notifications yet. Keep private consumers addressable by ID only until
  // the SDK has actually opened their standalone SSE response.
  const pending = new Map<string, NodeJS.Timeout>()
  function register(s: Session, waitForStream: boolean) {
    if (!waitForStream) return addSession(s)
    sessionsById.set(s.id, s)
    pending.set(s.id, setTimeout(() => {
      pending.delete(s.id)
      if (sessionsById.get(s.id) !== s) return
      removeSession(s.id)
      void s.transport.close().catch(() => {})
    }, 30000).unref())
  }
  function onStream(s: Session, res: express.Response) {
    if (!pending.has(s.id)) return
    const write = res.writeHead
    res.writeHead = function (...args: Parameters<typeof write>) {
      res.writeHead = write
      const result = write.apply(res, args)
      if (res.statusCode === 200 && sessionsById.get(s.id) === s && pending.has(s.id)) {
        clearTimeout(pending.get(s.id))
        pending.delete(s.id)
        addSession(s)
      }
      return result
    } as typeof write
  }
  app.use(express.json({ limit: '5mb' }))
  app.use('/mcp', (req, _res, next) => scopeMateRequest(req,req.body?.method,req.body?.params?.name,next))

  app.all('/mcp', async (req, res) => {
    const sessionId = (req.headers['mcp-session-id'] as string | undefined) ?? undefined
    // Per-request heartbeat is pure noise (every CC polls every ~5s) — it was
    // ~99% of channel.log. Only emit it under KA_CHANNEL_DEBUG; the meaningful
    // session lifecycle (init / close / re-adopt / 404) is logged below.
    if (process.env.KA_CHANNEL_DEBUG) {
      log(`/mcp ${req.method} sess=${sessionId ? sessionId.slice(0, 8) : '(new)'}`)
    }
    const existing = sessionId ? sessionsById.get(sessionId) : undefined
    if (existing) {
      if (req.method === 'GET') onStream(existing, res)
      await existing.transport.handleRequest(req as any, res as any, req.body)
      return
    }
    // A dev-channels CONSUMER reconnecting its notification SSE after a daemon
    // restart is GET-only — it never re-initializes, so a 404 makes it give up and
    // inbound silently dies (meanwhile the tool client re-inits on its own POST 404,
    // so outbound keeps working — that asymmetry IS the bug). The reconnect GET
    // carries ?name=<channel>, so instead of 404 we RE-ADOPT: rebuild a session
    // bound to the SAME stale id + channel and let this GET open its standalone SSE.
    // Inbound comes back with no CC restart and no manual touch.
    // Design principle (agreed): the daemon must NOT 404 a reconnect that tells us
    // its channel — re-adopt it, don't force the client to re-handshake.
    const reqName = (req.query as any)?.name
    const toolsOnly = (req.query as any)?.mode === 'tools'
    const privateConsumer = !!app.locals.privateSocket && req.query.mode === 'consumer'
    const channelName = sanitizeChannelName(reqName)
    const isSseReconnect = req.method === 'GET'
      && String(req.headers['accept'] ?? '').includes('text/event-stream')
      && !!reqName

    // Unknown session-id we can't re-adopt (a POST, or a GET without ?name) → 404 so
    // the tool client re-runs initialize (that path already self-heals on its own).
    if (sessionId && !isSseReconnect) {
      log(`unknown session-id ${sessionId}; returning 404 to force re-init`)
      res.status(404).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Session not found; please reinitialize' },
        id: (req.body && (req.body as any).id) ?? null,
      })
      return
    }

    if (runtimeTargetOf(channelName) && !toolsOnly) {
      log(`rejecting MCP session for ${channelName}: name is owned by a runtime target`)
      res.status(409).json({
        jsonrpc: '2.0',
        error: { code: -32002, message: `Channel name is already owned by runtime target: ${channelName}` },
        id: (req.body && (req.body as any).id) ?? null,
      })
      return
    }

    const reuseId = sessionId && isSseReconnect ? sessionId : undefined
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => reuseId ?? randomUUID(),
      onsessioninitialized: id => {
        // Fresh session (POST initialize). Re-adopt registers itself below instead.
        log(`mcp session init ${id} (channel=${channelName} #${channelNumberOf(channelName)}${toolsOnly ? ', tools-only' : ''})`)
        register({
          id, server, transport, name: channelName,
          createdAt: Date.now(), monoTs: process.hrtime.bigint(),
          consecutiveFails: 0, lastProbeOk: 0, toolsOnly,
        }, privateConsumer)
      },
    })
    transport.onclose = () => {
      const id = transport.sessionId ?? reuseId
      if (id) {
        clearTimeout(pending.get(id))
        pending.delete(id)
        log(`mcp session close ${id}`)
        removeSession(id)
      }
    }
    const server = createMcpServer(channelName, platform, {
      runtimeBridge: toolsOnly,
      stageFiles: toolsOnly && runtimeManager && platform.sendOriginal
        ? (chat, paths, ref, codexOnly) => runtimeManager.stageFiles(channelName, chat, paths, ref, codexOnly) : undefined,
      suppressReply: replyTarget => toolsOnly && (runtimeManager?.hasActiveDelivery(channelName, replyTarget) ?? false),
    })
    await server.connect(transport)

    if (reuseId) {
      // The consumer's GET is NOT an initialize handshake, so the SDK transport
      // would reject it ("Server not initialized"). Pre-seed it as an already-
      // initialized session bound to the stale id, register it so dispatch fanout
      // reaches it, THEN let the GET open the standalone SSE. (The consumer is
      // already initialized client-side — it just wants its stream back.)
      const wst = (transport as any)._webStandardTransport
      if (wst) { wst.sessionId = reuseId; wst._initialized = true }
      const adopted = {
        id: reuseId, server, transport, name: channelName,
        createdAt: Date.now(), monoTs: process.hrtime.bigint(),
        consecutiveFails: 0, lastProbeOk: 0, toolsOnly,
      }
      register(adopted, privateConsumer)
      onStream(adopted, res)
      log(`mcp session RE-ADOPT ${reuseId} (channel=${channelName} #${channelNumberOf(channelName)}${toolsOnly ? ', tools-only' : ''}) — consumer SSE reconnect, no 404`)
    }

    await transport.handleRequest(req as any, res as any, req.body)
  })

  const pausable = !!app.locals.privateSocket && ['telegram', 'lark'].includes(platform.name)
  // Private transport only. No await between checking activity and fencing the
  // next page. The PID prevents a delayed request from pausing the replacement.
  if (pausable) app.post('/api/prepare-restart', (req, res) => {
    const fields = platform.statusFields?.() ?? {}
    const busy = runtimeTargetEntries().some(([,t]) =>
      t.isBusy?.() !== false || ('state' in t && (t.state as any)?.held === true))
    if (req.body?.pid !== process.pid || fields.pending_attachment_batches !== 0 ||
        fields.pending_messages || busy || !transfers.pause()) {
      res.status(409).json({ok: false})
      return
    }
    res.json({ok: true, pid: process.pid})
  })
  app.get('/api/status', async (_req, res) => {
    const attachments = await inboxHealth(targetNames())
    const sessionList = Array.from(sessionsById.values()).map(s => ({
      id: s.id, name: s.name, tools_only: s.toolsOnly === true,
      age_seconds: Math.floor((Date.now() - s.createdAt) / 1000),
    }))
    const channelCounts: Record<string, number> = {}
    for (const [name, list] of byName) channelCounts[name] = list.length
    for (const [name, target] of runtimeTargetEntries()) {
      if (!(name in channelCounts)) channelCounts[name] = target.isAlive?.() === false ? 0 : 1
    }
    const owners: Record<string, string> = {}
    for (const [name, list] of byName) if (list.length) owners[name] = list[list.length - 1].id.slice(0, 8)
    const runtimeEntries = runtimeTargetEntries()
    const runtimeByName = new Map(runtimeEntries)
    const modelByName = new Map((runtimeManager?.registrations() ?? []).map(item => [item.name, item]))
    res.json({
      ok: true,
      pid: process.pid,
      local_transport: app.locals.privateProtocol ?? 'legacy',
      uptime_seconds: Math.floor(process.uptime()),
      mcp_sessions: sessionsById.size,
      fifo_cap_per_name: PER_NAME_FIFO_CAP,
      channels_online: channelCounts,
      attachments,
      active_owners: owners,
      channel_numbers: Object.fromEntries(
        targetNames()
          .map(n => [n, channelNumberOf(n)] as [string, number])
          .sort((a, b) => a[1] - b[1]),
      ),
      sessions: sessionList,
      runtime_targets: runtimeEntries.map(([name, target]) => ({
        name,
        runtime: target.runtime,
        ...('state' in target && target.state && typeof target.state==='object' && 'held' in target.state && target.state.held===true ?
          {holding:true,native_registered:modelByName.has(name)} : {}),
        alive: target.isAlive?.() ?? true,
        busy: target.isBusy?.() ?? true,
        ...(modelByName.get(name)?.observed_model ? { observed_model: modelByName.get(name)!.observed_model } : {}),
      })),
      dispatches_total: counters.dispatches,
      replies_total: counters.replies,
      replies_failed_total: counters.repliesFailed,
      codex_image_failure_turns_total: counters.codexImageFailureTurns,
      files_accepted_total: counters.filesAccepted,
      files_rejected_total: counters.filesRejected,
      files_unknown_total: counters.filesUnknown,
      transfers_in_flight: transfers.count,
      restart_guard: pausable,
      intake_paused: transfers.paused,
      last_delivery_timing: runtimeManager?.lastDelivery,
      probe_evicted_total: probeEvictedTotal,
      probe_reconnect_triggered_total: probeReconnectTriggeredTotal,  // M6 self-heals fired
      probes_sent_total: probesSentTotal,
      probe_failures_total: probeFailuresTotal,
      channel_alive: Object.fromEntries(
        targetNames().map(name => {
          const list = byName.get(name) ?? []
          const now = Date.now()
          // alive = a recent ping SUCCEEDED (newly-created sessions get a short
          // creation grace so they aren't reported dead during connect).
          const runtime = runtimeByName.get(name)
          const alive = (runtime?.isAlive?.() ?? !!runtime) || list.some(s =>
            (s.lastProbeOk > 0 && now - s.lastProbeOk < CHANNEL_FRESH_MS) ||
            (s.lastProbeOk === 0 && now - s.createdAt < PROBE_GRACE_MS))
          return [name, alive]
        }),
      ),
      route_miss_total: counters.routeMiss,
      cc_dispatches_total: counters.ccDispatches,
      // platform-specific fields (telegram: offset / poll health; lark: per-chat watermark …)
      ...(platform.statusFields?.() ?? {}),
    })
  })

  app.post('/api/shutdown', (_req, res) => {
    log('received /api/shutdown')
    res.json({ ok: true, shutting_down: true })
    setTimeout(() => process.exit(0), 200)
  })

  app.post('/api/runtimes/codex', async (req, res) => {
    if (transfers.paused) { res.status(503).json({ok:false,error:'restart pending'}); return }
    if (!runtimeManager) { res.status(503).json({ ok: false, error: 'Codex runtime routing is unavailable' }); return }
    const rawName = String(req.body?.name ?? '')
    const name = sanitizeChannelName(rawName)
    const cwd = String(req.body?.cwd ?? '')
    const socketPath = String(req.body?.socket_path ?? '')
    const endpoint = String(req.body?.endpoint ?? '')
    const threadId = String(req.body?.thread_id ?? '')
    const threadPath = String(req.body?.thread_path ?? '')
    // Older Workshop registrars may send `model`. Ignore it: Codex owns session settings.
    const allowUnpersistedThread = req.body?.allow_unpersisted_thread === true
    const secure = app.locals.privateSocket
    const validEndpoint = secure ? endpoint.startsWith('unix:///') : /^ws:\/\/127\.0\.0\.1:\d+$/.test(endpoint)
    if (!rawName || !cwd || !threadId || (secure ? !!socketPath || !validEndpoint : !socketPath.startsWith('/') && !validEndpoint)) {
      res.status(400).json({ ok: false, error: 'name, cwd, thread_id, and a loopback endpoint or absolute socket_path are required' }); return
    }
    try {
      const generation=req.body?.generation
      if(generation!==undefined&&(typeof generation!=='string'||!/^[a-f0-9-]{36}$/.test(generation))){res.status(400).json({ok:false});return}
      await transfers.track(() => runtimeManager.register({ name, generation, cwd, endpoint: validEndpoint ? endpoint : undefined, socketPath: socketPath || undefined, threadId, threadPath: threadPath || undefined, allowUnpersistedThread }))
      res.json({ ok: true, name })
    } catch (error: any) {
      log(`Codex runtime registration failed (${name}): ${error?.message ?? error}`)
      res.status(502).json({ ok: false, error: error?.message ?? String(error) })
    }
  })

  app.all('/api/runtimes/antigravity/:name', async(req,res)=>{
    // Registration can resume a handoff or emit a verification button.
    // The host retries automatically. Unregistration is still permitted.
    if(req.method==='POST' && transfers.paused){res.status(503).json({ok:false,error:'restart pending'});return}
    const name=req.params.name,generation=req.body?.generation
    if(!runtimeManager||!/^[a-z0-9_-]{1,64}$/.test(name)||typeof generation!=='string'||!/^[a-f0-9-]{36}$/.test(generation)){res.status(400).json({ok:false});return}
    try{
      if(req.method==='POST')await transfers.track(() => runtimeManager.registerAgy(name,generation))
      else if(req.method==='DELETE')await runtimeManager.unregisterAgy(name,generation)
      else {res.sendStatus(405);return}
      res.json({ok:true})
    }catch{res.status(409).json({ok:false,error:'host registration refused'})}
  })
  app.post(['/api/runtimes/codex/:name/session-switch','/api/runtimes/active/:name/session-switch'], async (req, res) => {
    if (!runtimeManager) { res.status(503).json({ ok: false }); return }
    const action = String(req.body?.action ?? '')
    if (action !== 'status' && transfers.paused) { res.status(503).json({ok:false,error:'restart pending'}); return }
    try {
      const run = () => runtimeManager.sessionSwitch(sanitizeChannelName(req.params.name), action, req.body?.thread_id, req.body?.cwd,req.body?.next_runtime,req.body?.hold_id)
      const result = await (action === 'status' ? run() : transfers.track(run))
      res.json({ ok: true, result })
    } catch (error: any) { res.status(409).json({ ok: false, error: error.message }) }
  })

  app.delete('/api/runtimes/codex/:name', async (req, res) => {
    if (!runtimeManager) { res.status(503).json({ ok: false, error: 'Codex runtime routing is unavailable' }); return }
    const name = sanitizeChannelName(req.params.name)
    res.json({ ok: true, name, removed: await runtimeManager.unregister(name,req.get('x-workshop-generation')) })
  })

  // Loopback automation entrypoint. Unlike tmux injection, this creates a
  // Channel-owned turn, so the normal runtime event path sends the final answer
  // to Telegram/Lark. It is scoped to an already registered Codex target.
  app.post(['/api/runtimes/codex/:name/deliver','/api/runtimes/active/:name/deliver'], async (req, res) => {
    if (transfers.paused) { res.status(503).json({ok:false,error:'restart pending'}); return }
    const name = sanitizeChannelName(req.params.name)
    const content = String(req.body?.content ?? '')
    const target = runtimeTargetOf(name)
    if (!content) { res.status(400).json({ ok: false, error: 'content is required' }); return }
    if (!target || (target.runtime !== 'codex' && !(req.path.includes('/active/') && target.runtime==='antigravity'))) {
      res.status(404).json({ ok: false, error: `Codex runtime target is not online: ${name}` }); return
    }
    try {
      await transfers.track(() => target.deliver({ content, meta: { channel_name: name, routed_target: name, source: 'cron' } }))
      if (target instanceof SwitchBuffer) {
        res.status(202).json({ ok: false, name, delivery: 'queued', automatic_replay: false })
        return
      }
      res.json({ ok: true, name, delivery: 'sent' })
    } catch (error: any) {
      if (error instanceof DeliveryFailure) {
        res.status(502).json({ ok: false, name, delivery: error.delivery, automatic_replay: false })
        return
      }
      res.status(502).json({ ok: false, error: runtimeFailureReason(error), automatic_replay: false })
    }
  })

  // /api/send — deterministic re-send of a reply the MODEL leaked as TEXT instead of
  // emitting a real tool_use (the Opus tool-call-as-text bug). The Stop hook detects
  // that leak, extracts {channel, target, text}, and POSTs here so the owner still
  // gets the message. Goes through the SAME path as the `reply` tool (resolveReplyTarget
  // policy + [#num-name] prefix + platform.send), so the active platform decides HOW to
  // send (telegram bot / lark webhook) — the caller never picks a platform. Loopback-only
  // by virtue of the daemon binding 127.0.0.1 (same as /api/shutdown). NO LLM involved.
  app.post('/api/send', async (req, res) => {
    if (transfers.paused) { res.status(503).json({ok:false,error:'restart pending'}); return }
    const { channel, target, text } = (req.body ?? {}) as { channel?: string; target?: string; text?: string }
    const ch = sanitizeChannelName(channel)
    const chatId = String(target ?? '')
    const body = String(text ?? '')
    if (!chatId || !body) { res.status(400).json({ ok: false, error: 'target and text required' }); return }
    const resolved = platform.resolveReplyTarget(chatId)
    if (!resolved) { res.status(403).json({ ok: false, error: `reply target not allowed: ${chatId}` }); return }
    const prefixed = `**[#${channelNumberOf(ch)}-${ch}]** ${body}`
    const err = await transfers.track(() => platform.send(resolved, prefixed)).catch(() => 'delivery unconfirmed')
    if (err) {
      counters.repliesFailed++
      log(`/api/send FAILED (ch=${ch} → ${resolved}): ${err}`)
      res.status(502).json({ ok: false, error: err }); return
    }
    counters.replies++
    log(`/api/send re-sent leaked reply (ch=${ch} → ${resolved}, hook repair)`)
    res.json({ ok: true, sent: true })
  })

  // Catch-all
  app.use((_req, res) => res.status(404).json({ ok: false, error: 'not_found' }))

  return app
}
