/**
 * TelegramPlatform — the channel-core Platform implementation for Telegram.
 *
 * channel-core provides the platform-independent kernel (sessions, routing,
 * dispatch, MCP server, HTTP, probe-M6 + reconnect). This module implements the
 * Platform interface — everything Telegram-specific:
 *   inbound    : Bot.api.getUpdates long-poll (single offset cursor)
 *   outbound   : Bot.api.sendMessage(owner_chat_id, …)
 *   identity   : isSelf = update.message.from.id === owner_chat_id
 *   attachment : getFile → download bytes to ATTACH_DIR
 *   flavor     : MCP instructions / reply description / typing ACK / status fields
 *
 * SECURITY: the bot token lives ONLY in this process (read from secrets.yaml
 * channels.telegram.token, in the shared config dir). CC sessions never see it —
 * they only send/receive via MCP. The entry point (channel-core/main.ts) wires
 * this platform into runChannelDaemon().
 */
import {downloadOriginal, releaseDownloads} from '../core/src/copyparty.ts'
import { transfers } from '../core/src/transfer.ts'
import { Bot, InputFile } from 'grammy'
import {verificationUrl} from '../../workshop/ops/runtimes/antigravity/verification-url.mjs'
import { randomUUID } from 'node:crypto'
import { retryTelegramEdit, canRetryTelegramSend } from './retry-edit.ts'
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'fs'
import { open, rename, unlink, lstat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { homedir } from 'os'
import { parse as parseYaml } from 'yaml'
import { parseRoutingPrefix, applyStickyRouting } from '../core/src/routing.ts'
import { resolveTargetToName } from '../core/src/sessions.ts'
import { totalTargetCount } from '../core/src/targets.ts'
import type { Platform, InboundDispatch } from '../core/src/platform.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
// Data dir holds state.json / channel.log / daemon.pid / attachments/ — the
// daemon's own runtime working files. Defaults to the daemon's own dir (prod:
// ~/.knowledge-assistant/channels/telegram-daemon). KA_DAEMON_DATA_DIR overrides
// it for isolated e2e tests (prod leaves it unset).
const DATA_DIR = process.env.KA_DAEMON_DATA_DIR || __dirname
const STATE_PATH = join(DATA_DIR, 'state.json')
const LOG_PATH = join(DATA_DIR, 'channel.log')
const PID_PATH = join(DATA_DIR, 'daemon.pid')
const ATTACH_DIR = join(DATA_DIR, 'attachments')

// Config dir holds the SHARED config.yaml (non-secret: port/poll_timeout under
// channels.telegram) and secrets.yaml (token/owner_chat_id under the same key) —
// the same two-bucket data layout the rest of ka uses. Resolved exactly like
// common.sh: KA_CONFIG_DIR override, else $KA_HOME/config (KA_HOME default
// ~/.knowledge-assistant). Tests point KA_CONFIG_DIR at a fixture so they
// exercise the real resolution path rather than a separate one.
const CONFIG_DIR = process.env.KA_CONFIG_DIR
  || join(process.env.KA_HOME || join(homedir(), '.knowledge-assistant'), 'config')
const CONFIG_YAML = join(CONFIG_DIR, 'config.yaml')
const SECRETS_YAML = join(CONFIG_DIR, 'secrets.yaml')

type Config = {
  http_host: string
  http_port: number
  poll_timeout: number      // getUpdates long-poll seconds (server-side)
  poll_hard_timeout_ms: number  // client-side hard cap on a single getUpdates; 0 = off
  token: string             // bot token (secrets.yaml channels.telegram.token)
  owner_chat_id: string     // only this Telegram user id may reach the daemon
}
type PendingMediaGroup = {
  mediaGroupId?: string
  updates: any[]
}
type State = {
  offset: number                              // next getUpdates offset = last update_id + 1
  channel_numbers?: Record<string, number>    // stable channel name → number (persisted)
  next_channel_number?: number                // next number to assign
  last_target?: string                        // sticky routing: last single explicit target (no prefix → here)
  pending_media_groups?: Record<string, PendingMediaGroup>
}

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

function loadConfig(): Config {
  const pub = readYaml(CONFIG_YAML)?.channels?.telegram ?? {}
  const sec = readYaml(SECRETS_YAML)?.channels?.telegram ?? {}
  return {
    http_host: String(pub.host ?? '127.0.0.1'),
    http_port: Number(pub.port ?? 9877),
    poll_timeout: Number(pub.poll_timeout ?? 25),
    // Client-side hard cap so a half-dead TCP socket can't hang the single-threaded
    // pollLoop until the OS TCP timeout (observed: a 9-min inbound outage). Default =
    // long-poll seconds + 10s buffer. Telegram's `timeout` is only a SERVER-side
    // promise to reply within N s — it does nothing if the reply never reaches us.
    poll_hard_timeout_ms: Number(pub.poll_hard_timeout_ms ?? (Number(pub.poll_timeout ?? 25) + 10) * 1000),
    // Secrets (token, owner_chat_id) come ONLY from secrets.yaml — never from
    // config.yaml or the environment. No silent default: an empty token/owner
    // is fail-closed in initTelegram (the daemon refuses to start).
    token: String(sec.token ?? ''),
    owner_chat_id: String(sec.owner_chat_id ?? ''),
  }
}

function loadState(): State {
  const empty: State = { offset: 0, channel_numbers: {}, next_channel_number: 1 }
  try {
    const s = JSON.parse(readFileSync(STATE_PATH, 'utf-8')) as State
    if (!Number.isSafeInteger(s?.offset) || s.offset < 0 ||
        (s.last_target !== undefined && typeof s.last_target !== 'string') ||
        (s.pending_media_groups !== undefined && (!s.pending_media_groups ||
         typeof s.pending_media_groups !== 'object' || Array.isArray(s.pending_media_groups)))) throw Error()
    const seen = new Set<number>()
    for (const [key, group] of Object.entries(s.pending_media_groups ?? {})) {
      if (!Array.isArray(group?.updates) || !group.updates.length) throw Error()
      for (const u of group.updates) {
        const msg = u?.message
        const album = String(msg?.media_group_id ?? '')
        if (!Number.isSafeInteger(u?.update_id) || u.update_id < 0 || u.update_id >= s.offset ||
            seen.has(u.update_id) || !album || msg?.from?.id !== Number(cfg.owner_chat_id) ||
            key !== String(msg.chat?.id ?? cfg.owner_chat_id)+':'+album ||
            (group.mediaGroupId !== undefined && group.mediaGroupId !== album) || !extractAttachment(msg)) throw Error()
        seen.add(u.update_id)
      }
    }
    return { ...empty, ...s }
  } catch (err:any) {
    if (err?.code === 'ENOENT') return empty
    throw Error('Cannot verify Telegram state; inspect the existing cursor and pending albums before restarting.')
  }
}

function saveState(state: State): void {
  const temporary = STATE_PATH+'.tmp-'+randomUUID()
  try {
    writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600, flag:'wx' })
    renameSync(temporary, STATE_PATH)
  } catch (err:any) {
    if (err?.code !== 'EEXIST') try { unlinkSync(temporary) } catch {}
    throw err
  }
}

// Do not acknowledge an update to Telegram if the durable offset write failed.
// Once committed, never automatically replay an ambiguous downstream delivery.
function commitUpdate(updateId: number, changes: Partial<State> = {}): void {
  const next = { ...state, ...changes, offset: updateId + 1 }
  saveState(next)
  state = next
}

// Module-scoped singletons. ASSIGNED IN initTelegram(), NOT at import time — so
// importing this module for unit tests triggers zero side effects (no config read,
// no token-missing exit, no Bot construction). The Platform methods close over
// these and only run after initTelegram() (called by server.ts main()).
let cfg: Config
let state: State
let OWNER_ID: number
let TOKEN: string
let bot: Bot
let lastPollAt = ''
let pollErrors = 0
let inboundFailed = false
let lastProgress = Date.now()
function inboundHealth() {
  const staleMs = Math.max(30_000, cfg.poll_timeout * 1000, cfg.poll_hard_timeout_ms) + 15_000
  if (Date.now() - lastProgress > staleMs) return 'stale'
  if (inboundFailed || failedGroups.size) return 'degraded'
  return lastPollAt ? 'healthy' : 'starting'
}
let running = true
// The core-bound dispatch handed to startInbound; handleUpdate calls it.
let inboundDispatch: InboundDispatch
const mediaGroupTimers = new Map<string, NodeJS.Timeout>()
const mediaGroupFlushes = new Map<string, Promise<void>>()
// If final cursor persistence fails, retry that write without resubmitting
// an already dispatched snapshot. New members may join the same group meanwhile.
const completedGroups = new Map<string, Set<number>>()
const failedGroups = new Set<string>()
const MEDIA_GROUP_SETTLE_MS = 1000

// ─────────────────────────── outbound: Telegram sendMessage (B2) ────────────────

// Telegram caps messages at 4096 chars. Split long replies, preferring paragraph
// boundaries when mode is 'newline'. Ported from the official telegram plugin.
const MAX_CHUNK_LIMIT = 4096
function chunk(text: string, limit: number, mode: 'length' | 'newline'): string[] {
  if (text.length <= limit) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = limit
    if (mode === 'newline') {
      const para = rest.lastIndexOf('\n\n', limit)
      const line = rest.lastIndexOf('\n', limit)
      const space = rest.lastIndexOf(' ', limit)
      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit
    }
    // Telegram receives independent UTF-8 payloads. Splitting a surrogate
    // pair would turn one emoji into two replacement characters on the wire.
    if (/[\uD800-\uDBFF]/.test(rest[cut-1]) && /[\uDC00-\uDFFF]/.test(rest[cut])) cut += cut===1 ? 1 : -1
    out.push(rest.slice(0, cut))
    // A chunk boundary is a transport detail, not a formatting boundary.
    // Keep leading newlines in the next chunk so joining the chunks always
    // reproduces the exact source text, including paragraph spacing.
    rest = rest.slice(cut)
  }
  if (rest) out.push(rest)
  return out
}

// Send `text` to a Telegram chat (the owner's DM), chunked. Returns null on
// success, or an error string. Sent as plain text (no parse_mode).
//
// Only explicit rate-limit rejection is safe to retry for message creation.
// Network/5xx responses can be ambiguous: Telegram may already have accepted the
// message. Never retry the whole reply or already acknowledged chunks blindly.
const SEND_MAX_ATTEMPTS = 4
function confirmedMessage(result: unknown, target: string | number, messageId?: number): boolean {
  const sent = result as {message_id?:number; chat?:{id?:number|string}} | null
  return !!sent && Number.isSafeInteger(sent.message_id) && sent.message_id! > 0 &&
    (messageId===undefined || sent.message_id===messageId) && String(sent.chat?.id)===String(target)
}
async function sendToTelegram(chatId: string | number, text: string): Promise<string | null> {
  const chunks = chunk(text, MAX_CHUNK_LIMIT, 'newline')
  for (const c of chunks) {
    let lastErr: string | null = null
    for (let attempt = 0; attempt < SEND_MAX_ATTEMPTS; attempt++) {
      try {
        const sent = await bot.api.sendMessage(chatId, c)
        if (!confirmedMessage(sent,chatId)) return 'Telegram message delivery unconfirmed'
        lastErr = null
        break
      } catch (e: any) {
        lastErr = 'Telegram message delivery failed (possibly partial; review before replay)'
        const retryAfter = e?.parameters?.retry_after
        const retryable = canRetryTelegramSend(e)
        if (!retryable || attempt === SEND_MAX_ATTEMPTS - 1) break
        const waitMs = retryAfter ? (retryAfter * 1000 + 250) : Math.min(1000 * 2 ** attempt, 8000)
        log(`sendMessage rate-limit retry (attempt ${attempt + 1}/${SEND_MAX_ATTEMPTS}, wait ${waitMs}ms)`)
        await new Promise((r) => setTimeout(r, waitMs))
      }
    }
    if (lastErr) return lastErr // surface → reply isError + repliesFailed++
  }
  return null
}

// ─────────────────────────── inbound attachments (photo/document/…) ─────────────

// Pull the first downloadable attachment off a Telegram message. photo is an
// array of sizes (last = largest). Returns null for a pure-text message.
const declaredSize=(a:any)=>Number.isSafeInteger(a?.file_size)&&a.file_size>=0?{fileSize:a.file_size}:{}
function extractAttachment(msg: any): { fileId: string; fileName: string; kind: string; fileSize?:number } | null {
  const photos=msg?.photo?.length?msg.photo:msg?.live_photo?.photo
  if (Array.isArray(photos) && photos.length) {
    const largest = photos[photos.length - 1]
    return { fileId: largest.file_id, fileName: `${largest.file_unique_id}.jpg`, kind: 'photo',...declaredSize(largest) }
  }
  const kinds = ['animation','document', 'video', 'audio', 'voice', 'live_photo', 'video_note', 'sticker'] as const
  for (const kind of kinds) {
    const a = msg?.[kind]
    if (a?.file_id) {
      const ext = kind === 'voice' ? '.ogg' : kind === 'sticker' ? (a.is_video?'.webm':a.is_animated?'.tgs':'.webp') : ['video','animation','live_photo','video_note'].includes(kind)?'.mp4':''
      return { fileId: a.file_id, fileName: a.file_name || `${a.file_unique_id}${ext}`, kind,...declaredSize(a) }
    }
  }
  for(const a of Object.values(msg??{}) as any[])if(typeof a?.file_id==='string'&&a.file_id){
    return {fileId:a.file_id,fileName:a.file_name||a.file_unique_id||'file',kind:'file',...declaredSize(a)}
  }
  return null
}

// Human-readable stand-in for `content` when an attachment arrives with no caption.
function attachmentPlaceholder(kind: string, fileName: string): string {
  if (kind === 'photo') return '[image]'
  if (kind === 'sticker') return '[sticker]'
  if (kind === 'voice') return '[voice]'
  if (kind === 'video' || kind === 'video_note') return '[video]'
  if (kind === 'audio') return '[audio]'
  return `[attachment: ${fileName}]`
}

// Resolve file_id → temporary Telegram file_path → download bytes to ATTACH_DIR.
// Returns the local absolute path, or '' on any failure (caller degrades to
// text-only delivery). The bot TOKEN never leaves the daemon.
// 🔴 Bounded retry that does NOT grow the poll budget. getFile/file-fetch hits a
// ~10% transient network "fetch failed" (all attachment kinds — NOT voice-
// specific). A single try silently lost the file; worst for voice, which the
// owner can't naturally re-send (a one-shot spoken utterance is gone for good).
// So we retry — but split the OLD single-try cap into several short tries so the
// single-threaded getUpdates pollLoop (which awaits this on the inbound critical
// path) is not hung any longer than before:
//   old: 1 try × 12s              = 12.0s worst case
//   new: 3 tries × 4s + backoff   = 13.3s worst case  (≈ unchanged)
// A healthy download returns on attempt 1 in <1s — retries only cost wall-clock
// when the network is actually flapping. HTTP 4xx (file gone/too big) is
// permanent → no retry. On total failure we still return '' → text-only delivery
// (message never dropped); offset is already advanced so replay/dedup is intact.
const ATTEMPT_TIMEOUT_MS = 4000
const MAX_DOWNLOAD_ATTEMPTS = 3
const RETRY_BACKOFF_MS = [400, 900]  // wait between attempt 1→2, then 2→3

// grammY's Node declarations still name the abort-controller polyfill.
// Its signal listener contract is implemented by Node's native AbortSignal;
// keep the original object so cancelling also reaches an in-flight API call.
function apiSignal(signal?: AbortSignal) {
  return signal as unknown as Parameters<typeof bot.api.getFile>[1]
}

async function downloadOnce(fileId: string, fileName: string, updateId: number, kind: string, directory:string, expected?:number): Promise<string> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), ATTEMPT_TIMEOUT_MS)
  try {
    const file = await bot.api.getFile(fileId, apiSignal(ctrl.signal))
    if (!file.file_path) throw new Error('getFile returned no file_path')
    // File download URL: prod uses api.telegram.org; TELEGRAM_API_ROOT (set only by
    // e2e tests) points it at the mock server. Behavior-preserving when unset.
    const fileBase = process.env.TELEGRAM_API_ROOT || 'https://api.telegram.org'
    const url = `${fileBase}/file/bot${TOKEN}/${file.file_path}`
    const res = await fetch(url, { signal: ctrl.signal })
    if (!res.ok) {
      const err: any = new Error(`download http ${res.status}`)
      err.permanent = res.status >= 400 && res.status < 500  // 4xx: file gone/too big — don't retry
      throw err
    }
    if(!res.body)throw Error('no download body')
    mkdirSync(directory, { recursive: true, mode:0o700 })
    if(!(await lstat(directory)).isDirectory())throw Error('invalid attachment directory')
    const chars=Array.from(fileName.replace(/[^\p{L}\p{N}\p{M} ._-]/gu,'_')).slice(-100)
    while(Buffer.byteLength(chars.join(''))>200)chars.shift()
    const safe = chars.join('').trim() || 'file'
    const dest = join(directory, `${updateId}-${safe}`)
    const tmp=join(directory,'.partial-'+randomUUID())
    const fd=await open(tmp,'wx',0o600)
    try{
      await pipeline(res.body,fd.createWriteStream(),{signal:ctrl.signal})
      const size=(await lstat(tmp)).size
      if((file.file_size!==undefined&&size!==file.file_size)||(expected!==undefined&&size!==expected))throw Error('incomplete attachment')
      await rename(tmp,dest)
      log('attachment saved ('+kind+', '+size+'B)')
    }finally{await fd.close();await unlink(tmp).catch(e=>{if(e.code!=='ENOENT')throw e})}
    return dest
  } finally {
    clearTimeout(timer)
  }
}

async function downloadAttachment(fileId: string, fileName: string, updateId: number, kind: string, directory:string, expected?:number): Promise<string> {
  let attempts = 0
  for (let attempt = 1; attempt <= MAX_DOWNLOAD_ATTEMPTS; attempt++) {
    attempts = attempt
    try {
      return await downloadOnce(fileId, fileName, updateId, kind, directory, expected)
    } catch (e: any) {
      const permanent = e?.permanent === true
      const willRetry = attempt < MAX_DOWNLOAD_ATTEMPTS && !permanent
      log(`attachment download attempt ${attempt}/${MAX_DOWNLOAD_ATTEMPTS} failed (${kind}, ${ATTEMPT_TIMEOUT_MS}ms cap)`
        + (permanent ? ' [permanent — no retry]' : willRetry ? ' [will retry]' : ''))
      if (!willRetry) break
      await sleep(RETRY_BACKOFF_MS[attempt - 1] ?? 1000)
    }
  }
  log(`attachment download gave up (${kind}) after ${attempts} attempt(s) → text-only`)
  return ''
}

// ─────────────────────────── inbound: getUpdates long-poll (B1/B3/B4) ───────────

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}

class AlbumRouteSaveError extends Error {}

// False means a durable album is still waiting for a consumer. Never infer
// that dispatch is safe to replay from an arbitrary downstream error.
async function deliverTelegramGroup(updates: any[], mediaGroupId?: string): Promise<boolean> {
  const orderedUpdates = [...updates].sort((a, b) => Number(a.update_id) - Number(b.update_id))
  const messages = orderedUpdates.map(u => u.message)
  const routingMessage = messages.find(msg => msg?.text || msg?.caption) ?? messages[0]
  const routingText = routingMessage?.text || routingMessage?.caption || ''
  const p = parseRoutingPrefix(routingText)
  const sticky = applyStickyRouting(p, state.last_target)
  const rawTargets = sticky.rawTargets
  let content = p.body
  if (!mediaGroupId) {
    // A standalone message and its sticky route share one commit point.
    commitUpdate(orderedUpdates[0].update_id, { last_target: sticky.lastTarget })
  } else if (sticky.lastTarget !== state.last_target) {
    const next = { ...state, last_target: sticky.lastTarget }
    try { saveState(next) }
    catch { throw new AlbumRouteSaveError('Telegram album route write failed') }
    state = next
  }

  const refs = orderedUpdates.flatMap(u => {
    const attachment = extractAttachment(u.message)
    const refs=attachment?[{u,attachment}]:[]
    // Telegram can expose a Live Photo's still frame and motion as separate files.
    const motion=u.message?.live_photo
    if(motion?.file_id && motion.file_id!==attachment?.fileId)refs.push({u,attachment:{kind:'live_photo',fileName:(motion.file_unique_id||'motion')+'.mp4',fileId:motion.file_id,...declaredSize(motion)}})
    return refs
  })
  const downloaded = await Promise.all(refs.map(async ({ u, attachment }) => {
    const path = await telegramPlatform.fetchAttachment({ ...attachment, updateId: u.update_id })
    return path ? { path, kind: attachment.kind, messageId: String(u.message?.message_id ?? '') } : null
  }))
  const attachments = downloaded.filter((item): item is NonNullable<typeof item> => item !== null)
  if (mediaGroupId && totalTargetCount() === 0) {
    await releaseDownloads(attachments)
    return false
  }
  const failed = refs.length - attachments.length
  if (!content && refs.length) content = refs.length > 1
    ? `[${refs.every(r=>r.attachment.kind==='photo')?'images':'attachments'}: ${refs.length}]`
    : attachmentPlaceholder(refs[0].attachment.kind, refs[0].attachment.fileName)
  if (failed) content += refs.length === 1
    ? '\n (attachment download failed; text only)'
    : `\n (${failed} attachment download(s) failed; remaining files only)`
  const first = messages[0]
  await inboundDispatch(rawTargets, content, {
    ...(!p.body && refs.length ? {attachment_placeholder:true} : {}),
    telegram_owner_dm: first.chat?.type==='private'&&String(first.chat.id)===cfg.owner_chat_id&&telegramPlatform.isSelf(first),
    ...((!p.matched && p.body!==routingText) || first.forward_origin || first.forward_date ? {literal_text:true} : {}),
    chat_id: first.chat?.id ?? cfg.owner_chat_id,
    sender_name: first.from?.first_name ?? first.from?.username ?? 'owner',
    sender_id: first.from?.id,
    message_id: messages.map(msg => msg?.message_id).filter(Boolean).join(','),
    ts: first.date,
    ...(mediaGroupId ? { media_group_id: mediaGroupId, batch_id: `telegram:${first.chat?.id}:${mediaGroupId}` } : {}),
  }, attachments)
  return true
}

function flushMediaGroup(groupKey: string): Promise<void> {
  const active = mediaGroupFlushes.get(groupKey)
  if (active) return active
  const pending = state.pending_media_groups?.[groupKey]
  if (!pending) return Promise.resolve()
  const timer = mediaGroupTimers.get(groupKey)
  if (timer) clearTimeout(timer)
  mediaGroupTimers.delete(groupKey)
  const mediaGroupId = pending.mediaGroupId ?? groupKey.slice(groupKey.indexOf(':') + 1)
  // Snapshot the members accepted by this flush. A later getUpdates response can
  // append another member with the same media_group_id while attachment downloads
  // are in flight; removing the whole group on completion would silently lose it.
  const flush = transfers.track(async () => {
    let deliveredIds = completedGroups.get(groupKey)
    if (!deliveredIds) {
      const snapshot = [...pending.updates]
      log(`media group flush: ${snapshot.length} item(s)`)
      if (!await deliverTelegramGroup(snapshot, mediaGroupId)) {
        failedGroups.delete(groupKey)
        scheduleMediaGroup(groupKey)
        return
      }
      deliveredIds = new Set<number>(snapshot.map(update => update.update_id))
      completedGroups.set(groupKey, deliveredIds)
    }
    const groups = { ...state.pending_media_groups }
    const current = groups[groupKey]
    const remaining = current.updates.filter(update => !deliveredIds.has(update.update_id))
    if (remaining.length) groups[groupKey] = { ...current, updates: remaining }
    else delete groups[groupKey]
    const next = { ...state, pending_media_groups: groups }
    saveState(next)
    state = next
    completedGroups.delete(groupKey)
    failedGroups.delete(groupKey)
    if (remaining.length) scheduleMediaGroup(groupKey)
  }).catch(error => {
    failedGroups.add(groupKey)
    if (completedGroups.has(groupKey) || error instanceof AlbumRouteSaveError) scheduleMediaGroup(groupKey)
    throw error
  }).finally(() => mediaGroupFlushes.delete(groupKey))
  mediaGroupFlushes.set(groupKey, flush)
  return flush
}

function scheduleMediaGroup(groupKey: string): void {
  const old = mediaGroupTimers.get(groupKey)
  if (old) clearTimeout(old)
  const timer = setTimeout(() => {
    mediaGroupTimers.delete(groupKey)
    if (!state.pending_media_groups?.[groupKey]) return
    // A restored batch may be scheduled before the runtime target reconnects.
    // Keep it durable instead of consuming it into the core's no-target prompt.
    if (transfers.paused || (!completedGroups.has(groupKey) && totalTargetCount() === 0)) {
      scheduleMediaGroup(groupKey)
      return
    }
    void flushMediaGroup(groupKey)
      .catch(() => log('media group flush failed'))
  }, MEDIA_GROUP_SETTLE_MS)
  timer.unref()
  mediaGroupTimers.set(groupKey, timer)
}

async function handleUpdate(u: any): Promise<'ok' | 'stop'> {
  if(u.callback_query){
    commitUpdate(u.update_id)
    const q=u.callback_query,match=/^wf:([yn]):([0-9a-f-]{36})$/.exec(q.data??'')
    const item=match&&forwardReviews.get(match[2])
    const valid=item&&q.from?.id===OWNER_ID&&q.message?.chat?.type==='private'&&String(q.message.chat.id)===cfg.owner_chat_id&&q.message.message_id===item.mid
    if(valid)item.finish(match![1]==='y'?'allow':'deny')
    void bot.api.answerCallbackQuery(q.id,{text:valid?'已记录':'无效或已过期'}).catch(()=>{})
    return 'ok'
  }
  const msg = u?.message
  const text: string = msg?.text ?? ''
  const caption: string = msg?.caption ?? ''
  const fromId: number | undefined = msg?.from?.id
  const attachment = msg ? extractAttachment(msg) : null

  // B3 self filter + empty drop: must be from the owner AND carry text OR a
  // downloadable attachment. Anything else is acked (offset advanced) not dispatched.
  if (!msg || !telegramPlatform.isSelf(msg) || (!text && !attachment)) {
    commitUpdate(u.update_id)
    if (msg && !telegramPlatform.isSelf(msg)) log(`drop non-owner update from=${fromId} (acked)`)
    return 'ok'
  }

  // B4 replay: defer if no runtime target is online — keep offset for replay on reconnect.
  if (totalTargetCount() === 0) {
    log(`(no runtime targets; keeping offset ${state.offset} for replay on reconnect)`)
    return 'stop'
  }

  const mediaGroupId = attachment && msg.media_group_id ? String(msg.media_group_id) : ''
  const groupKey = mediaGroupId ? `${String(msg.chat?.id ?? cfg.owner_chat_id)}:${mediaGroupId}` : ''
  // A later standalone message or a different album is an exact boundary. Flush
  // older groups first so the debounce timer cannot reorder the owner's input.
  for (const pendingKey of Object.keys(state.pending_media_groups ?? {})) {
    if (pendingKey === groupKey) continue
    // Waiting for an in-flight snapshot need not drain the group. A late
    // member must still use the OLD sticky route before processing this update.
    while (state.pending_media_groups?.[pendingKey]) {
      if (totalTargetCount() === 0) return 'stop'
      await flushMediaGroup(pendingKey)
    }
  }

  // B4 dedup truth: advance + persist the offset BEFORE delivery, so a crash or
  // session churn after this point can never re-dispatch the same update_id.
  if (mediaGroupId) {
    const pending = { ...state.pending_media_groups }
    const updates = pending[groupKey]?.updates ?? []
    if (!updates.some(existing => existing.update_id === u.update_id)) {
      pending[groupKey] = { mediaGroupId, updates: [...updates, u] }
    }
    commitUpdate(u.update_id, { pending_media_groups: pending })
    scheduleMediaGroup(groupKey)
    return 'ok'
  }

  // Routing (sticky) — for an attachment the prefix (and caption) lives in `caption`.
  // An explicit `to X` prefix routes to that list; a BARE message (no prefix) reuses
  // the last single target it was sent to (state.last_target). We record last_target
  // ONLY for a single, non-`all` explicit target — multi-target and `to all` do NOT
  // become sticky. A bare message with no remembered target (first ever) dispatches an
  // EMPTY list; an offline remembered target dispatches that name — both land on the
  // core "pick a channel / not found" prompt (no silent default). Colon has no semantic.
  await deliverTelegramGroup([u])
  return 'ok'
}

// Single long-poll loop (B1).
async function pollLoop(): Promise<void> {
  while (running) {
    let phase = 'getUpdates'
    try {
      // The client-side hard cap that bounds this call lives in grammY's
      // client.timeoutSeconds (set from poll_hard_timeout_ms in initTelegram). A stuck
      // getUpdates aborts there and lands in the catch below, which reconnects on the
      // next iteration (offset NOT advanced → no message lost). Without it grammY would
      // wait out its 500s default and hang inbound for ~8 min.
      const updates = await bot.api.getUpdates({
        offset: state.offset,
        timeout: cfg.poll_timeout,
        allowed_updates: ['message','callback_query'],
      })
      phase = 'handleUpdate'
      lastPollAt = new Date().toISOString()
      if (updates.length > 0) log(`getUpdates: ${updates.length} update(s); next offset=${state.offset}`)
      let deferred = false
      for (const u of updates) {
        // Leave the update unacknowledged for this or the replacement poller.
        if (transfers.paused) { deferred = true; break }
        const r = await transfers.track(() => handleUpdate(u))
        lastProgress = Date.now()
        if (r === 'stop') { deferred = true; break }
      }
      if (inboundFailed) log('Telegram inbound recovered')
      inboundFailed = false
      lastProgress = Date.now()
      if (deferred) await sleep(3000)
    } catch {
      // Keep exactly one consumer. Retry from the last committed offset;
      // never print update contents, transport URLs or filesystem errors.
      pollErrors++
      inboundFailed = true
      log(`${phase} failed; resuming from committed offset after backoff`)
      await sleep(3000)
    }
  }
}

// Anchor on first-ever boot: skip backlog Telegram is still holding so the daemon
// only delivers messages that arrive AFTER it starts. offset=-1 fetches just the
// latest pending update without confirming it; we set offset past it.
async function anchorOffsetIfFresh(): Promise<void> {
  if (existsSync(STATE_PATH)) return  // not a fresh boot — keep persisted offset
  try {
    const latest = await bot.api.getUpdates({ offset: -1, timeout: 0, allowed_updates: ['message','callback_query'] })
    if (latest.length > 0) {
      state.offset = latest[latest.length - 1].update_id + 1
      saveState(state)
      log(`anchored offset at ${state.offset} (skipped ${latest.length} backlog update(s))`)
    } else {
      saveState(state)
      log(`fresh boot, no backlog; offset starts at ${state.offset}`)
    }
  } catch {
    log(`anchor getUpdates failed (will start at offset ${state.offset})`)
  }
}

// ─────────────────────────── the Platform impl ──────────────────────────────────

type Decision='allow'|'deny'|'expired'
const forwardReviews=new Map<string,{mid:number,finish:(choice:Decision)=>void}>()
const verificationCards=new Map<string,{id:number,at:number}>()
export const telegramPlatform: Platform = {
  async verificationButton(mate,number,url){
    // Private Telegram user IDs are positive; ignore every inbound target.
    if(!/^[1-9]\d*$/.test(cfg.owner_chat_id)||!/^[a-z0-9_-]{1,64}$/.test(mate)||!verificationUrl(url))throw Error('invalid owner verification notice')
    const label='[#'+number+'-'+mate+']',text=label+' Google 要求本人验证，请使用此 mate 的订阅账号。验证后回到原会话继续；本轮未自动重试。'
    const options={link_preview_options:{is_disabled:true},reply_markup:{inline_keyboard:[[{text:'验证 '+mate+' 的 Google 账号 ↗',url}]]}}
    const old=verificationCards.get(mate)
    if(old&&Date.now()-old.at<10*60_000){
      try{await bot.api.editMessageText(cfg.owner_chat_id,old.id,text,options);old.at=Date.now();return}
      catch(e:any){
        if(e?.error_code===400&&/message is not modified/i.test(e.description||''))return
        if(e?.error_code!==400||!/message to edit not found|message can't be edited/i.test(e.description||''))throw Error('verification edit unconfirmed')
      }
    }
    const m=await bot.api.sendMessage(cfg.owner_chat_id,text,{...options,protect_content:true})
    verificationCards.set(mate,{id:m.message_id,at:Date.now()})
  },
  async reviewForward(mate,target,text,action='forward',signal){
    if(signal?.aborted)return 'deny'
    const token=randomUUID()
    const todo=action==='todo'
    const prompt=(todo?'['+mate+' · 待办 '+target+'] 是否应用以下字段变更？旧值 → 新值，仅本次有效。':'['+mate+' → '+target+'] 是否转发以下完整原文？仅本次有效。')+'\n\n'+text
    try{
      const msg=await bot.api.sendMessage(cfg.owner_chat_id,prompt,{link_preview_options:{is_disabled:true},reply_markup:{inline_keyboard:[[
        {text:todo?'确认更改待办':'确认转发',callback_data:'wf:y:'+token},{text:todo?'不修改':'不转发',callback_data:'wf:n:'+token}
      ]]}},apiSignal(signal))
      return await new Promise<Decision>(resolve=>{
        const cancel=()=>finish('deny')
        const finish=(choice:Decision)=>{
          if(!forwardReviews.delete(token))return
          signal?.removeEventListener('abort',cancel)
          clearTimeout(timer);resolve(choice)
          void bot.api.editMessageReplyMarkup(cfg.owner_chat_id,msg.message_id,{reply_markup:{inline_keyboard:[]}}).catch(()=>{})
        }
        const timer=setTimeout(()=>finish('expired'),43000)
        forwardReviews.set(token,{mid:msg.message_id,finish})
        if(signal?.aborted)cancel()
        else signal?.addEventListener('abort',cancel,{once:true})
      })
    }catch{return 'deny'}
  },
  name: 'telegram',
  send: (target, text) => sendToTelegram(target, text),
  async startStream(target: string, initialText: string): Promise<unknown> {
    const message = await bot.api.sendMessage(target, initialText)
    if (!confirmedMessage(message,target)) throw Error('Telegram placeholder unconfirmed')
    return { chatId: target, messageId: message.message_id }
  },
  async updateStream(handle: any, text: string): Promise<string | null> {
    // Telegram cannot edit a message beyond 4096 characters. Keep the live
    // preview on the first lossless chunk; finishStream sends the remainder as
    // follow-up messages once the turn is complete.
    const preview = chunk(text, MAX_CHUNK_LIMIT, 'newline')[0] ?? ' '
    return retryTelegramEdit(async () => {
      const edited = await bot.api.editMessageText(handle.chatId, handle.messageId, preview)
      if (!confirmedMessage(edited,handle.chatId,handle.messageId)) throw Error('Telegram edit unconfirmed')
    })
  },
  async sendOriginal(target, file) {
    if (target !== cfg.owner_chat_id) return 'rejected'
    for (let attempt = 0; ; attempt++) {
      try {
        const sent = await bot.api.sendDocument(target, new InputFile(file.bytes, file.name),
          { disable_content_type_detection: true }, apiSignal(globalThis.AbortSignal.timeout(60_000)))
        return confirmedMessage(sent,target) && sent.document?.file_id ? 'accepted' : 'unknown'
      } catch (e: any) {
        if (!canRetryTelegramSend(e) || attempt >= 2)
          return e?.error_code >= 400 && e.error_code < 500 ? 'rejected' : 'unknown'
        const seconds = Number(e.parameters?.retry_after || 1)
        await new Promise(resolve => setTimeout(resolve, seconds * 1000 + 250))
      }
    }
  },
  async finishStream(handle: any, text: string): Promise<string | null> {
    const parts = chunk(text, MAX_CHUNK_LIMIT, 'newline')
    const firstError = await telegramPlatform.updateStream!(handle, parts[0] ?? ' ')
    if (firstError || parts.length <= 1) return firstError
    return sendToTelegram(handle.chatId, parts.slice(1).join(''))
  },
  // SECURITY: always the configured owner, regardless of the chat_id the session
  // passed — a compromised/injected CC must not reach an arbitrary chat.
  resolveReplyTarget(_passedChatId: string): string | null {
    return cfg.owner_chat_id
  },
  replyToolDescription: 'Send a text message back to the owner via Telegram.',
  instructions(channelName: string, channelNumber: number): string {
    return `You are running as session channel "[${channelName}]". ` +
      'Incoming channel messages carry a meta tag with a `source` field — read it to know who sent it and how to reply:\n' +
      '• source="telegram": the owner sent this from Telegram (they read their phone/laptop, NOT this terminal; your transcript never reaches them). ' +
      'Reply with the `reply` tool, passing the chat_id from the tag. Replies are auto-prefixed with ' +
      `**[#${channelNumber}-${channelName}]** (number-name) so the owner knows which session answered and can route back by number, e.g. \`to ${channelNumber}:\`.\n` +
      '• source="cc": ANOTHER Claude Code session sent this; the tag also has `from_channel=<their channel>`. ' +
      'To answer them, call `send_to_channel` with target=<that from_channel>. Do NOT use `reply` for a cc message (that goes to the owner, not the sender).\n' +
      '• When `attachment_count` is present, treat all ordered `attachment_N_path` values as one request and inspect them together before replying. For a legacy single file, use `attachment_path`. ' +
      'The `content` is the shared caption, or a placeholder like "[image]"/"[images: N]" when the owner sent no caption.\n' +
      'Reply only when a response is actually warranted — do NOT reflexively bounce a message back (two CCs auto-replying to each other creates an infinite loop). ' +
      'For owner (telegram) messages a reply is normally expected; for cc messages, answer only if you have something to say.'
  },
  ackDelivery(target: string): void {
    void bot.api.sendChatAction(target, 'typing').catch(() => {})
  },
  statusFields() {
    const health = inboundHealth()
    return {
      ok: health === 'healthy' || health === 'starting',
      inbound_health: health,
      last_progress_age_ms: Math.max(0, Date.now() - lastProgress),
      poll_errors_total: pollErrors,
      last_poll_at: lastPollAt,
      offset: state.offset,
      pending_attachment_batches: Object.keys(state.pending_media_groups ?? {}).length,
      failed_attachment_batches: failedGroups.size,
    }
  },
  isSelf(msg: any): boolean {
    return msg?.from?.id === OWNER_ID
  },
  fetchAttachment(ref: any): Promise<string> {
    return downloadOriginal(ATTACH_DIR,dir=>downloadAttachment(ref.fileId, ref.fileName, ref.updateId, ref.kind, dir, ref.fileSize))
  },
  async startInbound(dispatch: InboundDispatch): Promise<void> {
    inboundDispatch = dispatch
    await anchorOffsetIfFresh()
    for (const groupKey of Object.keys(state.pending_media_groups ?? {})) scheduleMediaGroup(groupKey)
    log(`getUpdates long-poll starting (timeout=${cfg.poll_timeout}s, offset=${state.offset})`)
    void pollLoop()
  },
}

export function isNoopTelegramEdit(message: string): boolean {
  return /message is not modified/i.test(message)
}

// Load config/state, construct the Bot, and return the runChannelDaemon options
// (everything except `platform`). Side effects gated here (not at import) so unit
// tests can import telegramPlatform + pure helpers without booting.
export function initTelegram() {
  cfg = loadConfig()
  state = loadState()
  OWNER_ID = Number(cfg.owner_chat_id)
  TOKEN = cfg.token
  if (!TOKEN) {
    log(`FATAL: channels.telegram.token is empty in ${SECRETS_YAML} — daemon cannot poll Telegram. Exiting.`)
    process.exit(1)
  }
  if (!cfg.owner_chat_id) {
    log(`FATAL: channels.telegram.owner_chat_id is empty in ${SECRETS_YAML} — cannot filter to the owner. Exiting.`)
    process.exit(1)
  }
  // apiRoot override (env): prod unset → real api.telegram.org; e2e points it at a
  // mock Telegram Bot API for full black-box coverage without real Telegram.
  const apiRoot = process.env.TELEGRAM_API_ROOT
  // grammY's default client.timeoutSeconds is 500 (~8m20s) — THE reason a half-dead
  // socket hung inbound for ~9 min (grammY waited out its own 500s cap). Lower it to
  // poll_hard_timeout_ms so a stuck request aborts (grammY's own AbortSignal) and the
  // pollLoop's catch reconnects on the next iteration. 0 keeps grammY's 500s default.
  const clientOpts: Record<string, any> = {}
  if (apiRoot) clientOpts.apiRoot = apiRoot
  if (cfg.poll_hard_timeout_ms > 0) clientOpts.timeoutSeconds = Math.ceil(cfg.poll_hard_timeout_ms / 1000)
  bot = new Bot(TOKEN, { client: clientOpts })

  return {
    host: cfg.http_host,
    port: cfg.http_port,
    pidPath: PID_PATH,
    logger: log,
    numbering: {
      numbers: state.channel_numbers ?? {},
      next: state.next_channel_number ?? 1,
      persist: (numbers: Record<string, number>, next: number) => {
        const updated = { ...state, channel_numbers:numbers, next_channel_number:next }
        saveState(updated)
        state = updated
      },
    },
    codex: {
      platform: 'telegram' as const,
      bindingsPath: join(DATA_DIR, 'bindings.json'),
      externalChatId: cfg.owner_chat_id,
    },
  }
}

// Standard platform-plugin contract consumed by channel-core/main.ts:
// the universal entry dynamic-imports this module and expects { platform, init }.
export { telegramPlatform as platform, initTelegram as init }

// Pure helpers exported for unit tests (no module-state dependency).
export { chunk, extractAttachment, attachmentPlaceholder }
