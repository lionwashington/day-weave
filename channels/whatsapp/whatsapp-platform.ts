import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parse } from 'yaml'
import { downloadOriginal, useInbox } from '../core/src/copyparty.ts'
import { transfers } from '../core/src/transfer.ts'
import type { DaemonOptions } from '../core/src/daemon.ts'
import type { InboundDispatch, Platform } from '../core/src/platform.ts'
import { parseRoutingPrefix, applyStickyRouting } from '../core/src/routing.ts'
import { totalTargetCount } from '../core/src/targets.ts'
import { AgentApi, ApiError, mediaLimits } from './agent-api.ts'
import { LinkedChannel, type Driver } from './linked-channel.ts'

interface State {
  version: 1
  since: number
  offset: string
  agent?: string
  owner?: string
  last?: string
  seen: string[]
  numbers: Record<string, number>
  next: number
}

function cursor(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,19}$/.test(value) && BigInt(value) <= 9223372036854775807n
}

function load(file: string): State {
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new Error()
    const s = JSON.parse(readFileSync(file, 'utf8'))
    if (s.version !== 1 || !cursor(s.offset) || !Number.isSafeInteger(s.since) ||
        !Array.isArray(s.seen) || !s.numbers || !Number.isSafeInteger(s.next) ||
        (s.agent !== undefined && !/^\d+$/.test(s.agent)) ||
        (s.owner !== undefined && (!s.agent || !/^user:\d+$/.test(s.owner)))) throw new Error()
    return s
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw new Error('Invalid WhatsApp state; refusing to reset pairing or replay')
    // An offset-less 204 has no cursor. Start at zero and refuse retained
    // messages predating this installation, including after a restart.
    return {version:1, offset:'0', since:Math.floor(Date.now()/1000), seen:[], numbers:{}, next:1}
  }
}

function fileName(item: any) {
  const extensions: Record<string,string> = {'image/jpeg':'jpg','image/png':'png','image/webp':'webp',
    'application/pdf':'pdf','audio/ogg':'ogg','audio/mpeg':'mp3','video/mp4':'mp4'}
  const fallback = 'file.' + (extensions[String(item.mime_type).split(';')[0]] || 'bin')
  const name = String(item.filename || fallback).replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(-56)
  return randomUUID() + '-' + name
}

export async function storeOriginal(cache: string, item: any, data: Buffer) {
  if (!useInbox) {
    mkdirSync(cache, {recursive:true, mode:0o700})
    const s = lstatSync(cache)
    if (!s.isDirectory() || s.uid !== process.getuid?.() || s.mode & 0o077) return ''
  }
  return downloadOriginal(cache, async dir => {
    const file = join(dir, fileName(item))
    writeFileSync(file, data, {mode:0o600, flag:'wx'})
    return file
  })
}

export class WhatsApp implements Platform {
  readonly name = 'whatsapp'
  readonly replyToolDescription = 'Reply to the paired WhatsApp creator (chat_id: owner) only.'
  private state: State
  private file: string
  private cache: string
  private api: AgentApi
  private lastPoll = 0
  private progress = Date.now()
  private failures = 0
  private error = ''
  private deliveryFailures = 0

  constructor(dir: string, api: AgentApi) {
    this.cache = join(dir,'attachments')
    this.file = join(dir,'state.json')
    this.api = api
    this.state = load(this.file)
    this.save({})
  }

  private save(patch: Partial<State>) {
    const state = {...this.state, ...patch}
    const tmp = this.file + '.' + randomUUID()
    writeFileSync(tmp, JSON.stringify(state), {mode:0o600, flag:'wx', flush:true})
    renameSync(tmp, this.file)
    this.state = state
  }

  numbering() {
    return {numbers:this.state.numbers, next:this.state.next,
      persist:(numbers: Record<string,number>, next:number) => this.save({numbers, next})}
  }

  instructions(name: string, number: number) {
    return 'Channel ' + name + ' (#' + number + '). Reply to WhatsApp with reply(chat_id="owner"). ' +
      'For source=cc use send_to_channel with from_channel, never reply to the owner on behalf of another mate. ' +
      'Read originals at attachment_path when provided.'
  }

  resolveReplyTarget(id: string) {
    return this.state.owner && (!id || id === 'owner') ? 'owner' : null
  }

  isSelf(message: any) {
    return !!this.state.owner && message?.from === this.state.owner
  }

  async send(target: string, text: string) {
    if (target !== 'owner' || !this.state.owner) return 'WhatsApp: no paired destination'
    const error = await this.api.send(this.state.owner, text)
    if (error) this.deliveryFailures++
    return error
  }

  async fetchAttachment(message: any) {
    try {
      const item = message[message.type]
      const data = await this.api.media(message.type, item)
      return await storeOriginal(this.cache, item, data)
    } catch { return '' }
  }

  private async receive(m: any, dispatch: InboundDispatch) {
    if (typeof m?.from !== 'string' || !/^user:\d+$/.test(m.from) ||
        typeof m.id !== 'string' || !/^wamid\..+/.test(m.id) ||
        !/^\d+$/.test(m.timestamp) || Number(m.timestamp) < this.state.since ||
        (this.state.owner && !this.isSelf(m)) || m.type === 'reaction') return
    const id = createHash('sha256').update(m.id).digest('hex')
    if (this.state.seen.includes(id)) return

    // The API refuses /statuses for anyone other than the creator (131005).
    // Require proof on the first message. Later typing is only best effort.
    const first = !this.state.owner
    if (first) {
      try { await this.api.read(m.id) }
      catch (e) {
        if (e instanceof ApiError && e.status === 403 && e.code === 131005) return
        throw e
      }
      this.save({owner:m.from})
    }
    const media = Object.hasOwn(mediaLimits, m.type)
    const content = media ? m[m.type]?.caption ?? '' : m.type === 'text' ? m.text?.body : null
    const parsed = parseRoutingPrefix(typeof content === 'string' ? content : '')
    const route = applyStickyRouting(parsed, this.state.last)
    const path = media ? await this.fetchAttachment(m) : ''
    // Reserve before handing work to the runtime: replaying a tool-using turn
    // after a crash is unsafe. The batch cursor advances only after dispatch.
    this.save({seen:[...this.state.seen.slice(-511),id], last:route.lastTarget})
    if (!first) void this.api.read(m.id, true).catch(() => {})
    if (media && !path) {
      this.deliveryFailures++
      await this.send('owner', '附件下载或校验失败，未投递，请重发。')
    } else if (typeof content !== 'string' || (!media && !content.trim())) {
      await this.send('owner', '暂不支持此消息类型，请发送文字或文件。')
    } else {
      await dispatch(route.rawTargets, parsed.body || (media ? '[' + m.type + ']' : ''),
        {chat_id:'owner', message_id:id,...(!parsed.matched && parsed.body!==content ? {literal_text:true} : {})}, media ? [{path,kind:m.type,messageId:id}] : [])
    }
  }

  async poll(dispatch: InboundDispatch, ready = totalTargetCount() > 0): Promise<boolean> {
    const page = await this.api.updates(this.state.offset)
    this.progress = Date.now()
    if (page !== null) {
      const entry = page.entry?.[0]
      const change = entry?.changes?.[0]
      const value = change?.value
      if (page.object !== 'whatsapp_agent_platform' || page.entry?.length !== 1 ||
          typeof entry?.id !== 'string' || !/^\d+$/.test(entry.id) ||
          entry.changes?.length !== 1 || change.field !== 'messages' ||
          value?.messaging_product !== 'whatsapp' || !Array.isArray(value.messages ?? []) ||
          !cursor(page.next_offset) || BigInt(page.next_offset) <= BigInt(this.state.offset)) throw new ApiError()
      if (this.state.agent && this.state.agent !== entry.id) throw new ApiError(403)
      if (!this.state.agent) this.save({agent:entry.id})
      if (value.messages?.length && !ready) return false
      for (const m of value.messages ?? []) {
        await transfers.track(() => this.receive(m, dispatch))
        this.progress = Date.now()
      }
      this.save({offset:page.next_offset})
    }
    this.lastPoll = this.progress
    this.error = ''
    return true
  }

  async startInbound(dispatch: InboundDispatch) {
    let consecutive = 0
    for (;;) {
      try {
        if (!await this.poll(dispatch)) await delay(2000)
        consecutive = 0
      } catch (e) {
        this.failures++
        this.error = e instanceof ApiError && e.status ? 'HTTP ' + e.status : 'transport, protocol or state'
        await delay(Math.min(30_000,1000 * 2 ** Math.min(5,consecutive++)))
      }
    }
  }

  statusFields() {
    const age = Date.now() - this.progress
    const health = age > 90_000 ? 'stale' : this.error ? 'degraded' : this.lastPoll ? 'healthy' : 'starting'
    return {ok: health === 'healthy' || health === 'starting', inbound_health:health,
      last_progress_age_ms:age, last_poll_at:this.lastPoll ? new Date(this.lastPoll).toISOString() : '',
      poll_errors_total:this.failures, last_poll_error:this.error, paired:!!this.state.owner,
      delivery_failures_total:this.deliveryFailures}
  }
}

export function options(driver: Driver): DaemonOptions {
  const home = process.env.KA_HOME || join(homedir(),'.knowledge-assistant')
  const config = process.env.KA_CONFIG_DIR || join(home,'config')
  const dir = resolve(process.env.KA_DAEMON_DATA_DIR || join(home,'channels/whatsapp-daemon'))
  const settings = parse(readFileSync(process.env.KA_CONFIG || join(config,'config.yaml'),'utf8'))
  const port = settings.channels?.whatsapp?.port ?? 9875
  const file = join(config,'secrets.yaml')
  const stat = lstatSync(file)
  if (settings.channel_kind !== 'whatsapp' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new Error()
  const secret = parse(readFileSync(file,'utf8'))?.channels?.whatsapp
  const mode = settings.channels?.whatsapp?.transport ?? 'baileys'
  mkdirSync(dir, {recursive:true,mode:0o700})
  let platform: WhatsApp | LinkedChannel
  if (mode === 'baileys') {
    const stateDir = join(process.env.KA_STATE_DIR || join(home,'state'),'whatsapp')
    platform = new LinkedChannel(dir, stateDir, secret, driver, storeOriginal, undefined, settings.channels?.whatsapp?.self_chat)
  } else if (mode === 'agent' && !settings.channels?.whatsapp?.self_chat && typeof secret?.token === 'string' && secret.token && !/\s/.test(secret.token)) {
    platform = new WhatsApp(dir, new AgentApi(secret.token))
  } else throw new Error()
  return {platform, host:'127.0.0.1', port, pidPath:join(dir,'daemon.pid'),
    logger:msg => console.error('[whatsapp] ' + (/uncaughtException|unhandledRejection/.test(msg) ? 'runtime error' : msg)), numbering:platform.numbering(),
    codex:{platform:'whatsapp', bindingsPath:join(dir,'bindings.json'),externalChatId:'owner'}}
}
