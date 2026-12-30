/**
 * LarkPlatform — the channel-core Platform implementation for Lark.
 *
 * channel-core provides the platform-independent kernel (sessions, routing,
 * dispatch, MCP server, HTTP, probe-M6 + re-adopt reconnect). This module
 * implements the Platform interface — everything Lark-specific:
 *   inbound    : per-group `lark-cli im +chat-messages-list` polling
 *   outbound   : Lark group webhook POST (msg_type=text)
 *   identity   : isSelf = message.sender.id === self_open_id (+ sender_type user)
 *   watermark  : per-chat create_time (MINUTE precision) + message_id dedup
 *   attachment : original bytes via the common inbox (legacy: ATTACH_DIR)
 *   flavor     : MCP instructions / reply description / status fields
 *
 * SECURITY: only the owner's own messages (sender.id === self_open_id) are ever
 * dispatched (prompt-injection guard). Webhook tokens live ONLY in this process's
 * secrets.yaml (channels.lark, gitignored, never in git). The entry
 * (channel-core/main.ts) wires this platform into runChannelDaemon via the
 * { platform, init } contract.
 */
import {downloadOriginal, inboxBatchLimit, releaseDownloads, useInbox} from '../core/src/copyparty.ts'
import { transfers } from '../core/src/transfer.ts'
import { execFile } from 'child_process'
import { larkOriginal } from './original.ts'
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'fs'
import { chmod, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join, dirname, basename, resolve } from 'path'
import { fileURLToPath } from 'url'
import { homedir } from 'os'
import { parse as parseYaml } from 'yaml'
import { parseRoutingPrefix, applyStickyRouting } from '../core/src/routing.ts'
import { resolveTargetToName } from '../core/src/sessions.ts'
import { totalTargetCount } from '../core/src/targets.ts'
import type { Platform, InboundDispatch, StreamContext } from '../core/src/platform.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
// Data dir holds state.json / channel.log / daemon.pid / attachments/ — the
// daemon's own runtime working files. Defaults to the daemon's own dir (prod:
// ~/.knowledge-assistant/channels/lark-daemon). KA_DAEMON_DATA_DIR overrides it
// for isolated e2e tests (prod leaves it unset).
const DATA_DIR = process.env.KA_DAEMON_DATA_DIR || __dirname
const STATE_PATH = join(DATA_DIR, 'state.json')
const LOG_PATH = join(DATA_DIR, 'channel.log')
const PID_PATH = join(DATA_DIR, 'daemon.pid')
const ATTACH_DIR = join(DATA_DIR, 'attachments')   // downloaded inbound attachments

// Config dir holds the SHARED config.yaml (non-secret: port/poll/page_size/
// lark_cli_bin under channels.lark) and secrets.yaml (self_open_id + groups,
// each group's webhook_url being the secret). Resolved exactly like common.sh:
// KA_CONFIG_DIR override, else $KA_HOME/config (KA_HOME default
// ~/.knowledge-assistant). Tests point KA_CONFIG_DIR at a fixture.
const CONFIG_DIR = process.env.KA_CONFIG_DIR
  || join(process.env.KA_HOME || join(homedir(), '.knowledge-assistant'), 'config')
const CONFIG_YAML = join(CONFIG_DIR, 'config.yaml')
const SECRETS_YAML = join(CONFIG_DIR, 'secrets.yaml')

type GroupConfig = {
  name: string                       // display name, e.g. "Team Group"
  webhook_url: string                // Lark custom-bot webhook (holds a secret token)
  poll_interval_seconds?: number     // per-group override; falls back to global
}
type Config = {
  self_open_id: string               // only this Lark user (ou_…) may reach the daemon
  poll_interval_seconds: number      // default interval for groups without an override
  page_size: number                  // lark-cli chat-messages-list page size
  lark_cli_bin: string               // lark-cli binary (path or $PATH name)
  http_host: string
  http_port: number
  groups: Record<string, GroupConfig> // chatId(oc_…) → group config
}
type LarkAttachment = { messageId: string; resType: 'image' | 'file'; key: string; kind: string }
type LarkQueueItem = {
  ts: number
  pos: number
  sender: string
  scope: string
  text: string
  mid: string
  att: LarkAttachment | null
}
type State = {
  owner_fingerprint?: string
  last_seen_msg_time: Record<string, string>   // per-chat ISO watermark (create_time)
  recent_msg_ids?: Record<string, string[]>    // per-chat last RECENT_IDS_KEEP message_ids
  channel_numbers?: Record<string, number>     // stable channel name → number (persisted)
  next_channel_number?: number
  last_target_by_chat?: Record<string, string> // sticky routing: per-chat last single target (no prefix → here)
  pending_image_batches?: Record<string, LarkQueueItem[]> // durable one-poll lookahead for image bursts
}

const RECENT_IDS_KEEP = 100
const LARK_CLI_TIMEOUT_MS = 30000

function log(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}\n`
  try { writeFileSync(LOG_PATH, line, { flag: 'a' }) } catch {}
  process.stderr.write(line)
}

// Parse a yaml file into a plain object; missing/empty/malformed → {} (the
// caller fails closed on the absence of required fields, not on a read error).
function readYaml(path: string): any {
  try { return parseYaml(readFileSync(path, 'utf-8')) ?? {} } catch { return {} }
}

function pollInterval(value: unknown): number {
  const seconds = Number(value)
  // Non-finite or overflowing delays otherwise collapse to a 1ms timer.
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2147483647)
    throw Error('Invalid Lark poll interval')
  return Math.max(1, seconds)
}

function loadConfig(): Config {
  const pub = readYaml(CONFIG_YAML)?.channels?.lark ?? {}
  const sec = readYaml(SECRETS_YAML)?.channels?.lark ?? {}
  const groups: Record<string, GroupConfig> = sec.groups ?? {}
  const pageSize=Number(pub.page_size ?? 10)
  if(!Number.isInteger(pageSize)||pageSize<1||pageSize>RECENT_IDS_KEEP)
    throw Error('Invalid Lark page size: must fit the per-group dedup window')
  for (const group of Object.values(groups)) {
    if (group.poll_interval_seconds != null) pollInterval(group.poll_interval_seconds)
  }
  return {
    // Secrets (self_open_id, groups+webhook_url) come ONLY from secrets.yaml —
    // never from config.yaml or the environment. Empty self_open_id is
    // fail-closed in initLark (the daemon refuses to start).
    self_open_id: String(sec.self_open_id ?? ''),
    poll_interval_seconds: pollInterval(pub.poll_interval_seconds ?? 5),
    page_size: pageSize,
    lark_cli_bin: String(pub.lark_cli_bin ?? 'lark-cli'),
    http_host: String(pub.host ?? '127.0.0.1'),
    http_port: Number(pub.port ?? 9876),
    groups,
  }
}

function ownerFingerprint() {
  return createHash('sha256').update('lark:').update(cfg.self_open_id).digest('hex')
}

function loadState(): State {
  const empty: State = { last_seen_msg_time: {}, recent_msg_ids: {}, channel_numbers: {}, next_channel_number: 1 }
  // A first boot is not the same as an unreadable/corrupt existing cursor.
  const map = (v:unknown) => !!v && typeof v === 'object' && !Array.isArray(v)
  try {
    const s = JSON.parse(readFileSync(STATE_PATH, 'utf-8')) as State
    if (!map(s) || (s.owner_fingerprint !== undefined && s.owner_fingerprint !== ownerFingerprint()) ||
        [s.last_seen_msg_time,s.recent_msg_ids,s.channel_numbers,s.last_target_by_chat,
        s.pending_image_batches].some(v=>v !== undefined && !map(v)) ||
        Object.values(s.last_seen_msg_time ?? {}).some(v=>typeof v !== 'string' || !Number.isFinite(Date.parse(v))) ||
        Object.values(s.recent_msg_ids ?? {}).some(ids=>!Array.isArray(ids) || ids.some(id=>typeof id !== 'string')) ||
        Object.values(s.pending_image_batches ?? {}).some(items=>!Array.isArray(items) || items.some(
          item=>!item?.mid || !Number.isFinite(item.ts) || item.att?.kind !== 'image'))) throw Error()
    return {...empty, ...s}
  } catch (error:any) {
    if (error?.code === 'ENOENT') return empty
    throw Error('Cannot verify Lark state; check the configured owner and the existing cursor before restarting.')
  }
}

function commitState(patch: Partial<State>): void {
  // Merge against the latest state synchronously: other chats can finish
  // polling while this one downloads files. Publish only after rename.
  const next = {...state,...patch,owner_fingerprint:ownerFingerprint()}
  const temporary = STATE_PATH+'.tmp-'+randomUUID()
  try {
    writeFileSync(temporary, JSON.stringify(next, null, 2), {flag:'wx',mode:0o600})
    renameSync(temporary, STATE_PATH)
    state = next
  } catch (error:any) {
    if (error?.code !== 'EEXIST') {
      try { unlinkSync(temporary) } catch {}
    }
    throw new PollFailure('storage')
  }
}

function commitBatch(chatId:string, batch:LarkQueueItem[], pending:LarkQueueItem[], target?:string) {
  const ids = {...state.recent_msg_ids, [chatId]:[...(state.recent_msg_ids?.[chatId] ?? [])]}
  for (const item of batch) rememberMsgId(ids, chatId, item.mid)
  const batches = {...state.pending_image_batches}
  if (pending.length) batches[chatId] = pending
  else delete batches[chatId]
  commitState({
    pending_image_batches:batches,
    recent_msg_ids:ids,
    last_seen_msg_time:{...state.last_seen_msg_time, [chatId]:new Date(batch[batch.length-1].ts).toISOString()},
    ...(target ? {last_target_by_chat:{...state.last_target_by_chat,[chatId]:target}} : {}),
  })
}

// Module-scoped singletons. ASSIGNED IN initLark(), NOT at import time — so unit
// tests can import larkPlatform + pure helpers with zero side effects.
let cfg: Config
let state: State
let lastPollAt = ''
let pollErrors = 0
let running = true
let inboundDispatch: InboundDispatch
// Per-group scheduler bookkeeping.
const groupSuccess = new Map<string, number>()
const groupFailures = new Map<string, number>()
const groupIssues = new Map<string, string>()
let lastCard = 'untested'
let lastFile = 'untested'
// Attachment routing reuses the SAME sticky store as text (state.last_target_by_chat):
// lark images carry no channel of their own, so each attachment goes wherever this
// chat's last SINGLE-target message went — a `to spot:` text points subsequent images
// at spot; multi-target / `to all` never stick (rule A/D); none yet → the core
// "pick a channel" prompt. Persisted, so it survives a daemon restart. Mental model:
// "images go where my last message went."

// ─────────────────────────── lark-cli spawn (auth via lark-cli's own creds) ─────

// Use separate argv (including the configured executable) and EOF on stdin.
// A service must not hang waiting for a login prompt or expose CLI output.
function runLarkCli(bin: string, args: string[], cwd = process.cwd(), timeout = LARK_CLI_TIMEOUT_MS):
Promise<{ ok: boolean; data: any; raw: string; missing?: boolean }> {
  const command = [
    'export NVM_DIR="$HOME/.nvm"',
    'if [ -s "$NVM_DIR/nvm.sh" ]; then . "$NVM_DIR/nvm.sh"; fi',
    'builtin cd -P -- "$1" || exit 1',
    'shift',
    'unset BASH_ENV',
    'exec "$@"',
  ].join('\n')
  return new Promise(resolve => {
    const child = execFile('bash', ['-lc', command, 'ka-lark', cwd, bin, ...args], {
      cwd, timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error?.killed) { resolve({ok:false, data:null, raw:'timeout'}); return }
      let data
      try { data = JSON.parse(stdout) } catch { /* stderr may contain a refusal */ }
      const ok = !error && data?.ok === true && !data.error && (data.code ?? 0) === 0
      resolve({ok, data, raw:stdout || stderr, missing:[126,127,'ENOENT','EACCES'].includes(error?.code ?? 0)})
    })
    child.stdin?.end()
  })
}

// Never use free-form CLI details as a status field or log message.
export function pollReason(raw: string, missing = false) {
  if (missing) return 'cli_unavailable'
  if (raw === 'timeout') return 'timeout'
  if (/"code"\s*:\s*"?99991672\b|missing (?:scope|permission)|insufficient scope/i.test(raw)) return 'permission'
  if (/not logged in|login required|unauthenticated|keychain|(?:token|credential|session).{0,24}(?:invalid|expired|missing)|invalid_grant/i.test(raw)) return 'authentication'
  if (/\b(?:429|99991400)\b|rate limit|too many requests/i.test(raw)) return 'rate_limit'
  if (/\b(?:ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED)\b/i.test(raw)) return 'network'
  return 'poll_failed'
}

class PollFailure extends Error {}

async function fetchChatMessages(chatId: string): Promise<any[]> {
  const r = await runLarkCli(cfg.lark_cli_bin, [
    'im', '+chat-messages-list', '--as', 'user',
    '--chat-id', chatId,
    '--page-size', String(cfg.page_size),
    '--format', 'json',
  ])
  const messages = r.data?.data?.messages
  if (!r.ok) throw new PollFailure(pollReason(r.raw, r.missing))
  if (!Array.isArray(messages)) throw new PollFailure('invalid_response')
  return messages
}

// ─────────────────────────── pure helpers (exported for unit tests) ─────────────

// Lark text content. Card/interactive messages (`<card…>` / `[卡片]`) have no plain
// text → return '' (dropped). `⏎` is Lark's soft line-break char.
export function extractText(content: string | undefined | null): string {
  if (!content || typeof content !== 'string') return ''
  if (content.startsWith('<card') || content.includes('[卡片]')) return ''
  return content.replace(/<card[^>]*>.*?<\/card>/gs, '').replace(/⏎/g, '\n').trim()
}

// Lark create_time → epoch ms. 🔴 create_time is MINUTE precision ("2026-05-20 22:51"),
// so same-minute messages share a timestamp — the watermark uses strict `<` + msgid
// dedup (below) to avoid both re-delivery and same-minute drops.
export function parseLarkTime(t: string): number {
  if (!t) return 0
  const ms = new Date(t.replace(' ', 'T')).getTime()
  return Number.isFinite(ms) ? ms : 0
}

// Remember a delivered message_id per chat (ring of the last RECENT_IDS_KEEP) so a
// same-timestamp re-fetch is not re-delivered. Mutates the passed map; caller persists.
export function rememberMsgId(recent: Record<string, string[]>, chatId: string, mid: string): void {
  if (!mid) return
  const list = recent[chatId] ?? []
  if (list.includes(mid)) return
  list.push(mid)
  if (list.length > RECENT_IDS_KEEP) list.splice(0, list.length - RECENT_IDS_KEEP)
  recent[chatId] = list
}

// ─────────────────────────── outbound: Lark webhook POST (B2) ───────────────────

// Send `text` to a Lark group via its custom-bot webhook. `target` is the group
// chatId; we look up its webhook_url. Returns null on success, else an error string.
async function postToLarkWebhook(target: string, text: string, signal?: AbortSignal): Promise<string | null> {
  if (!Object.hasOwn(cfg.groups,target)) return 'unknown lark group'
  const group = cfg.groups[target]
  try {
    const resp = await fetch(group.webhook_url, {
      signal:signal ?? globalThis.AbortSignal.timeout(15_000),
      redirect:'error',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text } }),
    })
    // Only a top-level success is a receipt. Never log upstream bodies or
    // transport exceptions: either can contain the webhook URL or private text.
    const body = await resp.json()
    if (!resp.ok || body?.code !== 0 || body.error || body.ok===false ||
        (body.StatusCode !== undefined && body.StatusCode !== 0)) return 'Lark webhook did not confirm delivery'
    return null
  } catch {
    return 'Lark webhook delivery unknown'
  }
}

// A queue detail can be as large as the inbound message, plus framing.
// Budget the JSON-escaped UTF-8 text, leaving room for the webhook envelope.
async function sendPlainText(target: string, text: string): Promise<string | null> {
  const budget = 18_000
  if (Buffer.byteLength(JSON.stringify(text)) <= budget) return postToLarkWebhook(target, text)
  let start = 0, end = 0, bytes = 0
  for (const char of text) {
    const size = Buffer.byteLength(JSON.stringify(char)) - 2
    if (bytes + size > budget) {
      const error = await postToLarkWebhook(target, text.slice(start,end))
      if (error) return error
      start = end
      bytes = 0
    }
    end += char.length
    bytes += size
  }
  return postToLarkWebhook(target, text.slice(start))
}

type LarkStreamHandle = {
  mode: 'card' | 'fallback'
  target: string
  cardId?: string
  sequence: number
  text: string
  queue: Promise<string | null>
  progress?: { prefix: string; signal: AbortSignal; started: number }
}

// A webhook cannot edit or retract a message. Never send a partial answer,
// tool output or a growing transcript. Quiet turns need a timer, not a delta.
function startFallbackProgress(handle: LarkStreamHandle): void {
  const progress = handle.progress
  if (!progress || progress.signal.aborted) return
  const { signal, prefix, started } = progress
  let interval = 60_000
  const tick = () => {
    // Serialize with the final POST. A stalled progress POST can delay it by
    // at most three seconds and is never retried on an uncertain outcome.
    handle.queue = handle.queue.catch(() => null).then(async () => {
      if (signal.aborted) return null
      const minutes = Math.floor((Date.now() - started) / 60_000)
      const notice = minutes > 0 ? `已等待 ${minutes} 分钟，尚未收到最终结果。` : '已收到，正在处理。'
      const error = await postToLarkWebhook(handle.target, prefix + notice, AbortSignal.timeout(3_000))
      if (error) log('Lark progress notification failed; final delivery is unaffected')
      if (!signal.aborted) {
        timer = setTimeout(tick, interval)
        timer.unref()
        interval = Math.min(interval * 2, 300_000)
      }
      return null
    })
  }
  let timer = setTimeout(tick, 3_000)
  timer.unref()
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
}

/**
 * CardKit follows CommonMark soft-break rules, so a single newline between
 * ordinary prose lines may render as a space. Make those prose breaks explicit
 * while leaving block Markdown (lists, headings, quotes, tables) and fenced
 * code untouched.
 */
export function formatLarkCardMarkdown(text: string): string {
  const lines = text.split('\n')
  let fenced = false
  const blockLine = (line: string): boolean =>
    /^(?: {4}|\t)|^\s*(?:```|~~~|#{1,6}\s|>|[-+*]\s|\d+[.)]\s|(?:[-*_]\s*){3,})/.test(line) ||
    line.includes('|')

  return lines.map((line, index) => {
    const fence = /^\s*(?:```|~~~)/.test(line)
    const inFence = fenced
    if (fence) fenced = !fenced
    if (index === lines.length - 1 || inFence || fence || line === '') return line

    const next = lines[index + 1]
    if (next === '' || blockLine(line) || blockLine(next)) return line
    return `${line}<br>`
  }).join('\n')
}

function streamingCard(text: string): Record<string, unknown> {
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      streaming_mode: true,
      summary: { content: 'Generating response…' },
      streaming_config: {
        print_frequency_ms: { default: 70, android: 70, ios: 70, pc: 70 },
        print_step: { default: 1, android: 1, ios: 1, pc: 1 },
        print_strategy: 'fast',
      },
    },
    body: { elements: [{ tag: 'markdown', element_id: 'content', content: formatLarkCardMarkdown(text) || '…' }] },
  }
}

// CLI failures can contain private URLs or account details. Preserve only
// the diagnostic error code (including missing permissions on stderr).
function cardFailure(raw: string): string {
  if (raw === 'timeout') return raw
  const code = raw.match(/"code"\s*:\s*(\d{1,10})\b/)?.[1]
  return code ? `code=${code}` : 'unknown error'
}

async function callLarkApi(method: string, path: string, data: unknown, params?: unknown) {
  const args = ['api', method, path, '--as', 'bot', '--format', 'json']
  if (params !== undefined) args.push('--params', JSON.stringify(params))
  args.push('--data', JSON.stringify(data))
  const response = await runLarkCli(cfg.lark_cli_bin, args)
  // A killed CLI or malformed receipt is not a platform rejection. Only
  // switch transports for a terminal edit after an explicit API refusal.
  let envelope = response.data
  if (!envelope) {
    try { envelope=JSON.parse(response.raw) } catch { /* uncertain */ }
  }
  const code = envelope?.error?.code ?? envelope?.code
  return {
    ok: response.ok,
    refused: envelope?.ok===false && Number.isSafeInteger(code) &&
      ((code>=400 && code<500) || code>=10000),
    data: response.data?.data,
    error: response.ok ? undefined : cardFailure(response.raw),
  }
}

async function startCardStream(target: string, initialText: string, context?: StreamContext): Promise<LarkStreamHandle> {
  const handle: LarkStreamHandle = {
    mode: 'fallback', target, sequence: 0, text: initialText, queue: Promise.resolve(null),
  }
  // Only a verified inbound group message can opt in, never a cron job,
  // peer request, or the runtime's default chat for a missing reply address.
  if (context?.meta.lark_verified_owner === 'true' && context.meta.chat_id === target && !context.meta.source) {
    handle.progress = { prefix: context.prefix, signal: context.signal, started: Date.now() }
  }
  const created = await callLarkApi('POST', '/open-apis/cardkit/v1/cards', {
    type: 'card_json',
    data: JSON.stringify(streamingCard(initialText)),
  })
  const cardId = String(created.data?.card_id ?? '')
  if (!created.ok || !cardId) {
    lastCard = 'fallback'
    log(`CardKit create failed; using webhook delivery: ${created.error ?? 'missing card_id'}`)
    startFallbackProgress(handle)
    return handle
  }
  const sent = await callLarkApi('POST', '/open-apis/im/v1/messages', {
    receive_id: target,
    msg_type: 'interactive',
    content: JSON.stringify({ type: 'card', data: { card_id: cardId } }),
  }, { receive_id_type: 'chat_id' })
  if (!sent.ok || !sent.data?.message_id) {
    lastCard = 'fallback'
    log(`CardKit send failed; using webhook delivery: ${sent.error}`)
    startFallbackProgress(handle)
    return handle
  }
  handle.mode = 'card'
  lastCard = 'accepted'
  handle.cardId = cardId
  return handle
}

function enqueueCardUpdate(handle: LarkStreamHandle, text: string, finish: boolean): Promise<string | null> {
  handle.text = text
  handle.queue = handle.queue.catch(() => null).then(async () => {
    if (handle.mode !== 'card' || !handle.cardId) {
      return finish ? postToLarkWebhook(handle.target, text) : null
    }
    handle.sequence++
    const updated = await callLarkApi('PUT',
      `/open-apis/cardkit/v1/cards/${encodeURIComponent(handle.cardId)}/elements/content/content`,
      { content: formatLarkCardMarkdown(text) || ' ', sequence: handle.sequence, uuid: `ka-${handle.cardId}-${handle.sequence}` })
    if (!updated.ok) {
      if (finish && !updated.refused) return 'Lark final card update unconfirmed'
      // A card can be created and sent successfully, then lose update access or
      // hit a transient CardKit failure. Stop trying to edit that card and make
      // sure the completed answer still reaches the group through its webhook.
      handle.mode = 'fallback'
      log(`CardKit update failed; using webhook delivery: ${updated.error}`)
      if (!finish) startFallbackProgress(handle)
      return finish ? postToLarkWebhook(handle.target, text) : null
    }
    if (!finish) return null
    handle.sequence++
    const closed = await callLarkApi('PATCH',
      `/open-apis/cardkit/v1/cards/${encodeURIComponent(handle.cardId)}/settings`, {
        settings: JSON.stringify({ config: { streaming_mode: false, summary: { content: text.replace(/\s+/g, ' ').slice(0, 80) || ' ' } } }),
        sequence: handle.sequence,
        uuid: `ka-${handle.cardId}-${handle.sequence}`,
      })
    return closed.ok ? null : `CardKit close failed: ${closed.error ?? 'unknown error'}`
  })
  return handle.queue
}

// ─────────────────────────── inbound attachments (image/file/audio/video) ───────

// Lark attachment ref: image_key for images, file_key for file/audio/video.
// `lark-cli +chat-messages-list` renders a media message's content as a tagged string
// with the resource key embedded, e.g. "[Image: img_xxx]" / "[File: file_xxx …]". Pull
// the key out by msg_type; null for a pure-text/card message (no downloadable resource).
export function extractLarkAttachment(m: any): LarkAttachment | null {
  const mt: string = m?.msg_type ?? ''
  const content = String(m?.content ?? '')
  if (mt === 'image') {
    const mm = content.match(/img_[A-Za-z0-9_-]+/)
    return mm ? { messageId: m?.message_id ?? '', resType: 'image', key: mm[0], kind: 'image' } : null
  }
  if (mt === 'file' || mt === 'audio' || mt === 'media') {
    const mm = content.match(/file_[A-Za-z0-9_-]+/)
    return mm ? { messageId: m?.message_id ?? '', resType: 'file', key: mm[0], kind: mt } : null
  }
  return null
}

// Human-readable stand-in for `content` (lark media messages carry no caption here).
export function attachmentPlaceholder(kind: string): string {
  if (kind === 'image') return '[image]'
  if (kind === 'audio') return '[audio]'
  if (kind === 'media') return '[video]'
  return '[file]'
}

// Download a Lark message resource to ATTACH_DIR via `lark-cli +messages-resources-download`;
// return the absolute saved path (lark-cli reports it in data.saved_path, extension inferred).
// '' on any failure/timeout → caller degrades to text-only (message never dropped). Hard
// timeout so a stuck CLI can't wedge the per-group poller.
const ATTACH_DOWNLOAD_TIMEOUT_MS = 20000
async function downloadLarkAttachment(messageId: string, resType: string, key: string, kind: string, dir: string): Promise<string> {
  // With Copyparty, downloadOriginal already supplies a fresh private folder.
  // Otherwise isolate even identical resource names across concurrent groups.
  let temporary: string|undefined
  try {
    if (!useInbox) {
      const parent=join(await realpath(DATA_DIR),'attachments',basename(dir))
      await mkdir(parent,{recursive:true,mode:0o700})
      if(await realpath(parent)!==parent)throw Error()
      temporary=await mkdtemp(join(parent,'in-'))
      dir=temporary
    }
    const base = (messageId || key).replace(/[^A-Za-z0-9._-]/g, '_').slice(-80).replace(/^[.-]+/,'') || 'att'
    const result = await runLarkCli(cfg.lark_cli_bin, ['im', '+messages-resources-download',
      '--message-id', messageId, '--type', resType, '--file-key', key, '--output', base, '--as', 'user'],
      dir, ATTACH_DOWNLOAD_TIMEOUT_MS)
    const saved = result.ok && result.data?.data?.saved_path
    if (typeof saved !== 'string' || !saved) throw Error()
    const path=resolve(dir,saved)
    if (dirname(path)!==dir || await realpath(path)!==path) throw Error()
    const info=await lstat(path)
    if (!info.isFile() || info.nlink!==1 || info.uid!==process.getuid?.() || !info.size) throw Error()
    await chmod(path,0o600)
    temporary=undefined
    log('attachment saved (' + kind + ')')
    return path
  } catch {
    if (temporary) await rm(temporary,{recursive:true,force:true}).catch(()=>log('attachment cleanup failed'))
  }
  log('attachment download failed (' + kind + ')')
  return ''
}

// ─────────────────────────── inbound: per-group polling (B1/B3/B4) ──────────────

// Poll one Lark group: fetch → self-filter → watermark + msgid dedup → route →
// dispatch. Mirrors the telegram handleUpdate contract: persist the watermark
// BEFORE delivery (crash/churn never re-dispatches), and DON'T advance it when
// there are no MCP sessions (offline replay on reconnect).
async function pollGroup(chatId: string, group: GroupConfig): Promise<void> {
  // Watermark is OUR ISO string (set below via toISOString). First poll for a chat:
  // anchor at the START of the current minute and PERSIST it immediately.
  // 🔴 Lark create_time is MINUTE-precision ("2026-06-02 21:54" → 21:54:00). The old
  // `?? new Date().toISOString()` re-anchored to a *sub-minute* NOW on EVERY poll (never
  // persisted, since the only writer is the dispatch loop, which never ran) — so a
  // minute-floored message ts was ALWAYS `< NOW` → every message dropped; watermark and
  // dispatch stayed empty forever. Flooring to the minute + persisting fixes both: the
  // anchor stops floating, and same-minute messages (ts == floor) survive the strict `<`.
  let lastSeenIso = state.last_seen_msg_time[chatId]
  if (lastSeenIso === undefined) {
    const anchor = new Date(); anchor.setSeconds(0, 0)
    lastSeenIso = anchor.toISOString()
    commitState({last_seen_msg_time:{...state.last_seen_msg_time,[chatId]:lastSeenIso}})
  }
  // A failed fetch must not discard an existing attachment batch.
  const msgs = await fetchChatMessages(chatId)
  // If the operator abandons the restart, resume with this page, not a
  // later one that might have pushed these messages outside the poll window.
  while (transfers.paused) await new Promise(resolve => setTimeout(resolve, 250))
  await transfers.track(() => processPage(chatId, group, new Date(lastSeenIso).getTime(), msgs))
  groupSuccess.set(chatId, Date.now())
  lastPollAt = new Date().toISOString()
}

async function processPage(chatId: string, group: GroupConfig, lastSeenMs: number, msgs: any[]) {
  const recentIds = state.recent_msg_ids?.[chatId] ?? []
  const carried = state.pending_image_batches?.[chatId] ?? []
  const carriedIds = new Set(carried.map(item => item.mid))
  const seen = new Set([...recentIds, ...carriedIds])

  const queue: LarkQueueItem[] = []
  let invalid = false
  for (const m of msgs) {
    const sender = m?.sender ?? {}
    // B3 self-filter: only the owner, only real users (not bots).
    if (sender.id !== cfg.self_open_id) continue
    if (sender.sender_type && sender.sender_type !== 'user') continue
    const t = typeof m?.create_time === 'string' ? parseLarkTime(m.create_time) : 0
    if (!t) { invalid = true; continue }
    if (t < lastSeenMs) continue               // strict < keeps same-minute msgs
    const mid = m?.message_id ?? ''
    // Without a stable ID, replaying a provider page would start the same
    // task on every poll. Continue processing unrelated valid messages.
    if (typeof mid !== 'string' || !mid.trim()) { invalid = true; continue }
    if (seen.has(mid)) continue
    const att = extractLarkAttachment(m)
    const text = extractText(m?.content)
    if (!text && !att) continue                 // deliver if there's text OR a downloadable attachment
    seen.add(mid)
    // message_position is a per-chat monotonic sequence → use it to order messages
    // that share a (minute-precision) create_time, so a "text then image" pair keeps
    // its real order even within the same minute (needed for caption pairing).
    const pos = parseInt(m?.message_position ?? '0', 10) || 0
    // Keep replies/threads isolated even when Lark assigns consecutive message
    // positions in the same minute. Empty scope means an ordinary chat message.
    const scope = String(m?.root_id || m?.parent_id || '')
    queue.push({ ts: t, pos, sender: sender.name ?? 'owner', scope, text, mid, att })
  }
  queue.sort((a, b) => a.ts - b.ts || a.pos - b.pos)   // chronological (ts, then position)
  queue.unshift(...carried)

  for (let index = 0; index < queue.length;) {
    const firstItem = queue[index]
    const batch = [firstItem]
    if (firstItem.att?.kind === 'image') {
      while (index + batch.length < queue.length) {
        const next = queue[index + batch.length]
        const previous = batch[batch.length - 1]
        if (next.att?.kind !== 'image' || next.sender !== firstItem.sender || next.ts !== firstItem.ts ||
            (next.scope ?? '') !== (firstItem.scope ?? '') ||
            previous.pos <= 0 || next.pos <= 0 || next.pos !== previous.pos + 1) break
        batch.push(next)
      }
    }
    index += batch.length
    // B4 replay: no sessions at all → defer (keep watermark for replay on reconnect).
    if (totalTargetCount() === 0) {
      log(`(no runtime targets; keeping watermark for replay on reconnect, chat=${group.name})`)
      break
    }
    // Lark exposes no Telegram-like album id. Hold a trailing same-minute image
    // burst for exactly one poll so images split across the polling boundary can
    // join. The carry is durable; after restart the next poll flushes it.
    if (firstItem.att?.kind === 'image' && index === queue.length &&
        !batch.some(item => carriedIds.has(item.mid))) {
      commitBatch(chatId,batch,batch)
      break
    }
    // Keep the carry durable while downloading. Commit synchronously just
    // before dispatch: neither a lost target during fetch nor a later offline
    // message may consume or resurrect an earlier batch.
    function claim(target?:string) {
      if (!totalTargetCount()) return false
      commitBatch(chatId,batch,carried.slice(index),target)
      return true
    }

    if (batch.length > 1) {
      // A trailing group and the next page can exceed the backend limit.
      // Never publish a partial set, split it into unrelated model turns or
      // launch an unbounded number of CLI processes before finding out.
      if (useInbox && batch.length > inboxBatchLimit) {
        if (!claim()) break
        const error = await larkPlatform.send(chatId,
          '⚠️ 本组 '+batch.length+' 张图片未投递。每批最多 '+inboxBatchLimit+' 张，请分批发送，并等待上一批确认。')
        if (error) log('oversize image batch notice unconfirmed')
        continue
      }
      log(`image batch flush: ${batch.length} item(s)`)
      const stickyLast = state.last_target_by_chat?.[chatId]
      const rawTargets = stickyLast ? [stickyLast] : []
      const attachments: {path:string,kind:string,messageId:string}[] = []
      for (let offset=0; offset<batch.length; offset+=4) {
        const paths=await Promise.all(batch.slice(offset,offset+4).map(item=>
          larkPlatform.fetchAttachment({ ...item.att!, channel: rawTargets[0] ?? 'main' }).catch(()=>'')
        ))
        paths.forEach((path,i)=>{
          const item=batch[offset+i]
          if(path)attachments.push({path,kind:item.att!.kind,messageId:item.mid})
        })
      }
      let claimed = false
      try {
        claimed = claim()
        if (!claimed) break
      } finally {
        if (!claimed) await releaseDownloads(attachments)
      }
      let content = `[images: ${batch.length}]`
      if (attachments.length !== batch.length) content += `\n (${batch.length - attachments.length} attachment download(s) failed; remaining files only)`
      await inboundDispatch(rawTargets, content, {
        attachment_placeholder: true,
        chat_id: chatId,
        sender_name: firstItem.sender,
        sender_id: cfg.self_open_id,
        lark_verified_owner: true,
        message_id: batch.map(item => item.mid).join(','),
        ts: Math.floor(firstItem.ts / 1000),
        batch_id: `lark:${chatId}:${batch[0].mid}:${batch[batch.length - 1].mid}`,
      }, attachments)
      continue
    }

    const q = firstItem

    let rawTargets: string[]
    let content: string
    let attachment_path = ''
    let nextTarget: string | undefined
    let literal = false

    if (q.att) {
      // Attachment → the chat's sticky target (same store as text). lark images carry no
      // caption, so the persisted per-chat last_target is the only routing signal: a
      // single target (multi/`all` never stick). None yet → [] → core "pick a channel"
      // prompt (no silent default).
      const stickyLast = state.last_target_by_chat?.[chatId]
      rawTargets = stickyLast ? [stickyLast] : []
      attachment_path = await larkPlatform.fetchAttachment({ ...q.att, channel: rawTargets[0] ?? 'main' })
      content = attachmentPlaceholder(q.att.kind)
      if (!attachment_path) content += '\n (attachment download failed; text only)'
    } else {
      // Text. Sticky routing (SHARED with telegram via applyStickyRouting): an explicit
      // prefix routes to its list; a bare message reuses this chat's last single target,
      // or [] when there is none. Core (dispatchTargets) resolves the list — online
      // targets receive it, offline/unknown/empty are reported back with the online list.
      const p = parseRoutingPrefix(q.text)
      literal = !p.matched && p.body !== q.text
      const sticky = applyStickyRouting(p, state.last_target_by_chat?.[chatId])
      rawTargets = sticky.rawTargets
      content = p.body  // deliver content in every case (route-stripped / bare / unquoted)
      nextTarget = sticky.lastTarget
    }

    const files = attachment_path && useInbox ? [{path:attachment_path,kind:q.att!.kind,messageId:q.mid}] : undefined
    let claimed = false
    try {
      claimed = claim(nextTarget)
      if (!claimed) break
    } finally {
      if (!claimed && files) await releaseDownloads(files)
    }
    await inboundDispatch(rawTargets, content, {
      ...(q.att ? {attachment_placeholder:true} : {}),
      chat_id: chatId,            // the Lark group → reply routes back here
      sender_name: q.sender,
      sender_id: cfg.self_open_id,
      lark_verified_owner: true,
      message_id: q.mid,
      ...(literal ? {literal_text:true} : {}),
      ts: Math.floor(q.ts / 1000),
      ...(attachment_path && !useInbox ? {
        attachment_path,
        attachment_kind: q.att?.kind ?? '',
      } : {}),
    }, files)
  }
  if (invalid) throw new PollFailure('invalid_response')
}

function groupInterval(group:GroupConfig) {
  return pollInterval(group.poll_interval_seconds ?? cfg.poll_interval_seconds)
}

// The global interval is a default, not a minimum or a clock quantum.
function startPollScheduler(): void {
  for (const [chatId, group] of Object.entries(cfg.groups)) {
    let inFlight = false
    const tick = (): void => {
      if (!running || transfers.paused || inFlight) return
      inFlight = true
      pollGroup(chatId, group)
        .then(() => {
          groupFailures.delete(chatId)
          groupIssues.delete(chatId)
        })
        .catch(error => {
          const reason = error instanceof PollFailure ? error.message : 'processing'
          groupIssues.set(chatId, reason)
          groupFailures.set(chatId, (groupFailures.get(chatId) ?? 0) + 1)
          pollErrors++
          log('group poll failed: ' + reason)
        })
        .finally(() => { inFlight = false })
    }
    tick()
    setInterval(tick, groupInterval(group) * 1000)
  }
}

// ─────────────────────────── the Platform impl ──────────────────────────────────

export const larkPlatform: Platform = {
  name: 'lark',
  send: sendPlainText,
  async sendOriginal(target, file) {
    if (!Object.hasOwn(cfg.groups, target)) return 'rejected'
    try {
      const receipt = await larkOriginal(cfg.lark_cli_bin, target, file)
      lastFile = receipt
      return receipt
    } catch { lastFile = 'unknown'; return 'unknown' }
  },
  startStream: startCardStream,
  updateStream: (rawHandle, text) => enqueueCardUpdate(rawHandle as LarkStreamHandle, text, false),
  finishStream: (rawHandle, text) => enqueueCardUpdate(rawHandle as LarkStreamHandle, text, true),
  // Multi-group policy: reply goes to the group the message came from, IFF it's a
  // configured group (only pre-configured groups are reachable). null → rejected.
  resolveReplyTarget(passedChatId: string): string | null {
    return Object.hasOwn(cfg.groups,passedChatId) ? passedChatId : null
  },
  replyToolDescription: 'Send a text message back to the Lark group it came from (pass the chat_id from the incoming tag).',
  instructions(channelName: string, channelNumber: number): string {
    return `You are running as session channel "[${channelName}]". ` +
      'Incoming channel messages carry a meta tag with the sender info — read it to know how to reply:\n' +
      '• Owner messages from Lark: the owner sent this from a Lark group (they read Lark on phone/laptop, NOT this terminal; your transcript never reaches them). ' +
      'Reply with the `reply` tool, passing the `chat_id` from the tag — it routes back to that same group. Replies are auto-prefixed with ' +
      `**[#${channelNumber}-${channelName}]** so the owner knows which session answered and can route back by number, e.g. \`to ${channelNumber}:\`.\n` +
      '• When `attachment_count` is present, all ordered `attachment_N_path` values belong to ONE request: inspect them together and reply once. A legacy single file uses `attachment_path`. NEVER `ls` the attachments directory or read paths not named in the message.\n' +
      '• source="cc": ANOTHER Claude Code session sent this; the tag also has `from_channel=<their channel>`. ' +
      'To answer them, call `send_to_channel` with target=<that from_channel>. Do NOT use `reply` for a cc message (that goes to the Lark group, not the sender).\n' +
      'Reply only when a response is actually warranted — do NOT reflexively bounce a message back (two CCs auto-replying to each other creates an infinite loop). ' +
      'For owner (Lark) messages a reply is normally expected; for cc messages, answer only if you have something to say.'
  },
  statusFields() {
    const groups = Object.entries(cfg.groups)
    const pending = Object.entries(state.pending_image_batches ?? {}).filter(([,batch]) => batch.length)
    const active = pending.filter(([id]) => Object.hasOwn(cfg.groups, id)).length
    const stale = groups.some(([id, group]) => {
      const last = groupSuccess.get(id)
      const interval = groupInterval(group)
      return last !== undefined && Date.now() - last > Math.max(120_000, interval * 4000)
    })
    const issues = [...new Set(groupIssues.values())].sort()
    const degraded = !groups.length || issues.includes('authentication') || issues.includes('permission') ||
      issues.includes('storage') ||
      [...groupFailures.values()].some(n => n >= 3)
    const health = degraded ? 'degraded' : stale ? 'stale'
      : groups.every(([id]) => groupSuccess.has(id)) ? 'healthy' : 'starting'
    return {
      ok: health === 'healthy' || health === 'starting',
      inbound_health: health,
      lark_poll_issues: issues,
      lark_groups_checked: groupSuccess.size,
      lark_groups_total: groups.length,
      lark_last_card_start: lastCard,
      lark_last_file: lastFile,
      poll_errors_total: pollErrors,
      last_poll_at: lastPollAt,
      watermarks: state.last_seen_msg_time,
      pending_attachment_batches: active,
      inactive_attachment_batches: pending.length - active,
    }
  },
  isSelf(msg: any): boolean {
    const sender = msg?.sender ?? {}
    return sender.id === cfg.self_open_id && (!sender.sender_type || sender.sender_type === 'user')
  },
  // Download an image/file/audio/video resource to ATTACH_DIR; '' on any failure.
  fetchAttachment(ref: any): Promise<string> {
    if (!ref?.key || !ref?.messageId) return Promise.resolve('')
    const sub = (ref.channel || 'main').replace(/[^A-Za-z0-9._-]/g, '_')
    return downloadOriginal(join(ATTACH_DIR, /^\.+$/.test(sub)?'main':sub),
      dir=>downloadLarkAttachment(ref.messageId, ref.resType, ref.key, ref.kind, dir))
  },
  startInbound(dispatch: InboundDispatch): void {
    inboundDispatch = dispatch
    const groupCount = Object.keys(cfg.groups).length
    log(`lark per-group polling starting (${groupCount} group(s), default ${cfg.poll_interval_seconds}s)`)
    startPollScheduler()
  },
}

// Load config/state, validate, and return the runChannelDaemon options (everything
// except `platform`). Side effects gated here (not at import) so unit tests stay pure.
export function initLark() {
  cfg = loadConfig()
  state = loadState()
  if (!cfg.self_open_id) {
    log(`FATAL: channels.lark.self_open_id is empty in ${SECRETS_YAML} — cannot filter to owner. Exiting.`)
    process.exit(1)
  }
  if (Object.keys(cfg.groups).length === 0) {
    log(`WARN: no groups configured — daemon will run but poll nothing until channels.lark.groups in ${SECRETS_YAML} is set.`)
  }
  return {
    host: cfg.http_host,
    port: cfg.http_port,
    pidPath: PID_PATH,
    logger: log,
    numbering: {
      numbers: {...state.channel_numbers},
      next: state.next_channel_number ?? 1,
      persist: (numbers: Record<string, number>, next: number) => {
        commitState({channel_numbers:{...numbers}, next_channel_number:next})
      },
    },
    codex: {
      platform: 'lark' as const,
      bindingsPath: join(DATA_DIR, 'bindings.json'),
      externalChatId: Object.keys(cfg.groups)[0] ?? '',
    },
  }
}

// Standard platform-plugin contract consumed by channel-core/main.ts.
export { larkPlatform as platform, initLark as init }
