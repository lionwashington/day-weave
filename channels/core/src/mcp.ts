// Per-session MCP server factory — platform-independent. Extracted from
// telegram-channel/server.ts (R1a). The two tools:
//   reply           → owner via platform.send (platform-flavored description/instructions)
//   send_to_channel → another CC channel (CC↔CC), pure core (fanout/ccLoopGuard)
// All platform-specific text/IO crosses the injected Platform.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { ListToolsRequestSchema, CallToolRequestSchema, type CallToolRequest, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { transfers } from './transfer.ts'
import { log } from './log.ts'
import { counters } from './counters.ts'
import { sanitizeChannelName } from './routing.ts'
import {
  channelNumberOf, sessionsOf,
} from './sessions.ts'
import { onlineTargetListStr, runtimeTargetEntries, runtimeTargetOf, targetCount, targetNames } from './targets.ts'
import { localMatePeer } from './local-mate-peer.ts'
import { CHANNEL_FRESH_MS, PROBE_GRACE_MS } from './probe.ts'
import { ccLoopGuard, deliverToTarget } from './dispatch.ts'
import type { Platform } from './platform.ts'

export interface ChannelMcpOptions {
  stageFiles?: (chat: string, paths: string[], ref: string, codexOnly: boolean) => Promise<number>
  /** Codex gets inbound/final delivery from the runtime bridge, not MCP notifications. */
  runtimeBridge?: boolean
  /** Suppress a manual reply only while that bridge owns this reply target's inbound turn. */
  suppressReply?: (chatId: string) => boolean
}

export function createMcpServer(channelName: string, platform: Platform, options: ChannelMcpOptions = {}): Server {
  const runtimeBridgeInstructions = options.runtimeBridge
    ? '\nThis connection belongs to a Codex runtime bridge. For an owner message delivered by that bridge, ' +
      'return the answer normally and DO NOT call `reply`; the bridge streams and sends the final answer automatically. ' +
      '`reply` remains available for an explicit out-of-band message.' +
      (options.stageFiles ? ' Exception: to return requested workspace originals use reply(chat_id="current",reply_ref=<current reference>,files=["report.pdf"]) without text, then answer normally. Current Codex image generations are delivered automatically. Never attach credentials.' : '')
    : ''
  const s = new Server(
    { name: `${platform.name}-channel`, version: '0.1.0' },
    {
      capabilities: { tools: {}, experimental: { 'claude/channel': {} } },
      instructions: platform.instructions(channelName, channelNumberOf(channelName)) + runtimeBridgeInstructions,
    },
  )

  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'reply',
        description: platform.replyToolDescription + (options.runtimeBridge
          ? ' During an owner turn return text normally. ' + (options.stageFiles ? 'To attach requested originals call reply with chat_id=current, reply_ref and files only. Generated Codex images are automatic.' : '')
          : ''),
        inputSchema: {
          type: 'object',
          properties: {
            chat_id: { type: 'string', description: 'chat_id to reply in (from the incoming channel tag).' },
            text: { type: 'string', description: 'Message text. Sent as plain text.' },
            ...(options.stageFiles ? {reply_ref:{type:'string',description:'Required for files: copy the current Channel reply_ref. Never reuse a previous turn.'},
              files: {type: 'array', minItems: 1, maxItems: 5, items: { type: 'string' },
              description: 'Stage workspace files (relative or absolute), current request Copyparty originals or a previous generated image from this Codex thread (absolute). Up to 28 MiB total; omit text.'}} : {}),
          },
          required: options.stageFiles ? ['chat_id'] : ['chat_id', 'text'],
        },
      },
      {
        name: 'send_to_channel',
        description:
          'Submit a message to another mate by name. Submission does not confirm completion. ' +
          'The recipient receives it tagged with source="cc" and from_channel=<your channel>; ' +
          'it can reply by calling send_to_channel with target=<that from_channel>. ' +
          `Use target="all" to broadcast to every online channel. This does NOT reach ${platform.name} — use \`reply\` for the owner.`,
        inputSchema: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'Target channel name (or "all" to broadcast).' },
            text: { type: 'string', description: 'Message text.' },
          },
          required: ['target', 'text'],
        },
      },
      {
        name: 'list_channels',
        description:
          'List every Claude Code session (channel) currently connected to this daemon, with its ' +
          'stable number, name, and LIVE status. The daemon pings each session about every 5s, so ' +
          '`alive` is real-time liveness (an actual recent ping succeeded) — not a guess from logs. ' +
          'Use this to see who is online before send_to_channel or a broadcast. No arguments.',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  }))

  s.setRequestHandler(CallToolRequestSchema, async req => {
    if (req.params.name === 'list_channels') return handleTool(req)
    if (transfers.paused) {
      return { isError: true, content: [{ type: 'text', text: 'Restart pending. Request not submitted.' }] }
    }
    return transfers.track(() => handleTool(req))
  })

  async function handleTool(req: CallToolRequest): Promise<CallToolResult> {
    // ── reply → owner via the platform ──────────────────────────────────────
    if (req.params.name === 'reply') {
      const input = req.params.arguments
      // Older Codex threads can retain the pre-files schema across a daemon
      // upgrade. Reserve this envelope for staging; never deliver it as text.
      const legacy = typeof input?.text === 'string' && input.text.startsWith('@files:')
      if (input && (Object.hasOwn(input, 'files') || legacy)) {
        try {
          if (!options.stageFiles || typeof input.chat_id !== 'string') throw Error()
          let args = input
          if (legacy) {
            if (input.chat_id !== 'current' || Object.keys(input).length !== 2 ||
                typeof input.text !== 'string' || input.text.length > 32768) throw Error()
            const payload = JSON.parse(input.text.slice('@files:'.length))
            if (!payload || Object.keys(payload).some(key => !['reply_ref','files'].includes(key))) throw Error()
            args = {chat_id:'current', ...payload}
          }
          if (!Array.isArray(args.files) || typeof args.reply_ref !== 'string' ||
              Object.keys(args).some(key => !['files','chat_id','reply_ref'].includes(key))) throw Error()
          const count = await options.stageFiles(input.chat_id, args.files, args.reply_ref, legacy)
          return { content: [{ type: 'text', text: count+' original(s) staged for this reply; not yet sent. Finish the turn normally.' }] }
        } catch {
          return { content: [{ type: 'text', text: 'No new files staged. Check active owner turn, scope, regular file, permissions and size.' }], isError: true }
        }
      }
      const args = (req.params.arguments ?? {}) as { chat_id?: string; text?: string }
      const chatId = args.chat_id ?? ''
      const text = args.text ?? ''
      if (typeof chatId !== 'string' || !chatId || typeof text !== 'string' || !text.trim() ||
          chatId === 'current' || (input && Object.hasOwn(input,'reply_ref'))) {
        return { content: [{ type: 'text', text: 'chat_id and text are required' }], isError: true }
      }
      // Telegram always maps to the owner. Resolve *before* de-duplication;
      // distinct configured Lark groups remain distinct actual recipients.
      const target = platform.resolveReplyTarget(chatId)
      if (!target) {
        return { content: [{ type: 'text', text: 'reply target not allowed' }], isError: true }
      }
      // A Codex Channel turn already has exactly one outbound owner: the runtime
      // bridge, which streams deltas and finalizes the same Telegram/Lark message.
      // If the model also calls reply (legacy MCP instructions encouraged this),
      // sending here creates a second answer. A TUI/out-of-band call is preserved
      // because suppressReply is true only for that Channel-owned delivery's target.
      if (options.suppressReply?.(target)) {
        log(`reply suppressed during runtime-owned delivery (ch=${channelName})`)
        return {
          content: [{ type: 'text', text: 'not sent separately: the active runtime bridge will deliver this turn final automatically' }],
        }
      }
      // Prefix with the channel's STABLE number + name, e.g. **[#7-ka-dev2]** — lets
      // the owner identify the sender and route back by number (`to 7:`).
      const prefixed = `**[#${channelNumberOf(channelName)}-${channelName}]** ${text}`
      let err: string | null
      try { err = await platform.send(target, prefixed) }
      catch { err = 'delivery unconfirmed' }
      if (err) {
        log(`reply failed (ch=${channelName}): ${err}`)
        counters.repliesFailed++
        return { content: [{ type: 'text', text: `send error: ${err}` }], isError: true }
      }
      counters.replies++
      return { content: [{ type: 'text', text: `sent to ${chatId} as [#${channelNumberOf(channelName)}-${channelName}]` }] }
    }

    // ── send_to_channel → another CC channel (CC↔CC), never the platform ──────
    if (req.params.name === 'send_to_channel') {
      const args = (req.params.arguments ?? {}) as { target?: string; text?: string }
      const text = args.text ?? ''
      const rawTarget = args.target ?? ''
      if (typeof rawTarget !== 'string' || !rawTarget.trim() || typeof text !== 'string' || !text.trim()) {
        return { content: [{ type: 'text', text: 'target and text are required' }], isError: true }
      }
      const target = String(rawTarget).toLowerCase() === 'all' ? 'all' : sanitizeChannelName(rawTarget)
      // Broadcast EXCLUDES the sender's own channel sessions.
      const names = target === 'all'
        ? targetNames().filter(name => name !== channelName)
        : [target]
      const count = names.reduce((sum, name) => sum + targetCount(name), 0)
      if (count === 0) {
        const msg = target === 'all'
          ? `no other channel online to broadcast to. online: ${onlineTargetListStr()}`
          : `channel "${target}" not online. online: ${onlineTargetListStr()}`
        return { content: [{ type: 'text', text: msg }], isError: true }
      }
      counters.ccDispatches++
      log(`cc-dispatch from=${channelName} to=${target} [${count} targets]`)
      ccLoopGuard(channelName, target)
      // A routing name alone is not sufficient authority for unattended peer shell.
      const peerShell = target!=='all' && runtimeTargetOf(target)?.runtime==='antigravity' && await localMatePeer(channelName)
      const results = await Promise.allSettled(names.map(name => deliverToTarget(name, text, {
          source: 'cc',
          from_channel: channelName,
          ...(peerShell ? {workshop_peer_verified:'true'} : {}),
          ts: Math.floor(Date.now() / 1000),
        }, target)))
      const unconfirmed = names.filter((_, i) => {
        const result = results[i]
        return result.status !== 'fulfilled' || !result.value
      })
      if (unconfirmed.length) {
        return { isError: true, content: [{ type: 'text', text:
          `Submission unconfirmed for: ${unconfirmed.join(', ')}. Check recipients before retrying.` }] }
      }
      return { content: [{ type: 'text', text:
        `Submitted to "${target}" [${names.length} mate(s)] as from_channel=${channelName}; completion not confirmed.` }] }
    }

    // ── list_channels → the live roster (number / name / alive) ──────────────
    // Same source of truth as GET /api/status: `alive` = a probe ping succeeded
    // within CHANNEL_FRESH_MS (or the session is still within its creation grace).
    if (req.params.name === 'list_channels') {
      const now = Date.now()
      const runtimeByName = new Map(runtimeTargetEntries())
      const rows = targetNames().map(name => ({
        num: channelNumberOf(name),
        name,
        runtime: runtimeByName.get(name)?.runtime ?? 'cc',
        online: targetCount(name) > 0,
        alive: (runtimeByName.get(name)?.isAlive?.() ?? runtimeByName.has(name)) || sessionsOf(name).some(sess =>
          (sess.lastProbeOk > 0 && now - sess.lastProbeOk < CHANNEL_FRESH_MS) ||
          (sess.lastProbeOk === 0 && now - sess.createdAt < PROBE_GRACE_MS)),
      })).sort((a, b) => a.num - b.num)
      const body = rows.length === 0
        ? 'no channels connected'
        : rows.map(r =>
            `#${r.num} ${r.name}${r.name === channelName ? ' (you)' : ''} [${r.runtime}] — ` +
            `${r.alive ? 'alive' : (r.online ? 'online (no recent ping)' : 'offline')}`,
          ).join('\n')
      const header = `${rows.length} channel(s) — liveness from the daemon's ~5s ping probe:`
      return { content: [{ type: 'text', text: `${header}\n${body}` }] }
    }

    return { content: [{ type: 'text', text: `unknown: ${req.params.name}` }], isError: true }
  }

  return s
}
