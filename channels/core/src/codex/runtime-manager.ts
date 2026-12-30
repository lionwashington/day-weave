import { AppServerClient } from './app-server-client.ts'
import { CodexChannelTarget, type CodexChannelEvent } from './channel-target.ts'
import { SwitchBuffer } from './switch-buffer.ts'
import { BindingStore, type ChannelPlatform } from '../bindings.ts'
import { DeliveryFailure, registerRuntimeTarget, runtimeFailureReason, unregisterRuntimeTarget, targetCount } from '../targets.ts'
import { channelNumberOf } from '../sessions.ts'
import type { Platform } from '../platform.ts'
import { log } from '../log.ts'
import { counters } from '../counters.ts'
import { sendOriginals } from '../outbound.ts'
import { mkdirSync, writeFileSync, renameSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { AntigravityTarget, callHost } from '../antigravity-target.ts'

export interface CodexRuntimeRegistration {
  name: string
  generation?: string
  cwd: string
  endpoint?: string
  socketPath?: string
  threadId?: string
  threadPath?: string
  allowUnpersistedThread?: boolean
}

export interface CodexRuntimeConfig {
  platform: ChannelPlatform
  bindingsPath: string
  externalChatId: string
  requestTimeoutMs?: number
}

type ManagedTarget = { target: CodexChannelTarget; client: AppServerClient; registration: CodexRuntimeRegistration }

interface ActiveStream {
  timing: { received: number; started?: number; first?: number; ack?: number }
  preview: AbortController
  target: string
  prefix: string
  text: string
  handle: Promise<unknown>
  lastUpdate: number
  timer?: NodeJS.Timeout
  update?: Promise<void>
  startFailed?: boolean
  progress?: string
}

export class CodexRuntimeManager {
  private readonly platform: Platform
  private readonly config: CodexRuntimeConfig
  private readonly bindings: BindingStore
  private readonly targets = new Map<string, ManagedTarget>()
  private readonly streams = new Map<string, ActiveStream>()
  private readonly waiting = new WeakMap<object, {id:string; queued:boolean}>()
  lastDelivery?: {ack_ms: number|null; queue_ms: number|null; runtime_ms: number|null; first_text_ms: number|null; delivery_ms: number}
  private readonly registrationQueues = new Map<string, Promise<unknown>>()
  private readonly connectingClients = new Map<string, AppServerClient>()
  private readonly generations = new Map<string, number>()
  private stopped = false
  private readonly switches = new Map<string, SwitchBuffer>()
  private readonly agy = new Map<string, AntigravityTarget>()
  private readonly expected = new Map<string,string>()
  private allowed(name:string, runtime:string) {
    if(this.expected.has(name)&&this.expected.get(name)!==runtime)throw Error('runtime not selected')
  }
  registerAgy(name:string,generation:string){
    return this.serialize(name,async()=>{
      this.allowed(name,'antigravity')
      if(this.stopped||this.targets.has(name))throw Error('another runtime owns mate')
      const socket=join(process.env.KA_STATE_DIR||join(process.env.KA_HOME||join(homedir(),'.knowledge-assistant'),'state'),'antigravity',name+'.sock')
      const s=await AntigravityTarget.discover(name,socket,generation)
      const old=this.agy.get(name)
      if(old?.generation===generation){if(old.registration.threadId!==s.id||old.registration.cwd!==s.cwd)throw Error('identity changed')
        old.lastSeen=Date.now();old.registration.model=s.model
        this.resumeHandoff(name)
        if(s.verificationPending===true&&this.platform.verificationButton){
          // Claim from the discovered, generation-bound socket, never from the
          // registration POST, a tool argument, a delta, or a model message.
          try{
            const response=await callHost(socket,'/claim-verification',generation,{})
            let buf='';for await(const b of response){buf+=b;if(buf.length>4096)throw Error('oversize')}
            await this.platform.verificationButton(name,channelNumberOf(name),JSON.parse(buf).url)
          }catch{log('Google verification button delivery unconfirmed for '+name+'; not replayed')}
        }
        return}
      if(old){if(old.isAlive()||old.isBusy())throw Error('old host still active');unregisterRuntimeTarget(name,old);old.closed=true}
      const a=new AntigravityTarget(name,socket,generation,{threadId:s.id,cwd:s.cwd,model:s.model},join(dirname(this.config.bindingsPath),'attachments'),
        (event,src)=>this.onEvent(name,event,src.meta.chat_id||this.config.externalChatId,src.meta),
        this.platform.reviewForward?.bind(this.platform),
        this.config.platform==='telegram' || this.config.platform==='whatsapp',this.config.platform==='lark',
        !!this.platform.sendOriginal)
      if(!this.switches.has(name))registerRuntimeTarget(a)
      this.agy.set(name,a)
      this.resumeHandoff(name)
    })
  }
  unregisterAgy(name:string,generation:string){return this.serialize(name,async()=>{
    const a=this.agy.get(name);if(!a||a.generation!==generation)return false
    a.closed=true;this.agy.delete(name);unregisterRuntimeTarget(name,a);return true
  })}

  constructor(platform: Platform, config: CodexRuntimeConfig) {
    this.platform = platform
    this.config = config
    this.bindings = new BindingStore(config.bindingsPath)
    const dir = join(dirname(config.bindingsPath), 'session-switches')
    if (existsSync(dir)) for (const file of readdirSync(dir)) {
      if (!/^[a-z0-9_-]+\.json$/.test(file)) continue
      const name = file.slice(0, -5)
      const saved=JSON.parse(readFileSync(join(dir,file),'utf8'))
      if(saved.expectedRuntime)this.expected.set(name,saved.expectedRuntime)
      if(!saved.held)continue
      const buffer = new SwitchBuffer(name, join(dir, file))
      this.switches.set(name, buffer)
      registerRuntimeTarget(buffer)
    }
  }

  // Handoff is durable before acknowledgement. A Channel restart may resume
  // pending entries only on the original runtime, workspace and thread.
  private resumeHandoff(name: string) {
    const buffer = this.switches.get(name)
    const receipt = buffer?.state.upgrade
    if (!buffer || !receipt?.released || buffer.draining) return
    const managed = this.targets.get(name)
    const agy = this.agy.get(name)
    const target = managed?.target ?? agy
    const reg = managed?.registration ?? agy?.registration
    if (target && reg && target.runtime === receipt.runtime && reg.threadId === receipt.threadId &&
        reg.cwd === receipt.cwd && target.isAlive()) this.drain(name, buffer, target)
  }

  private drain(name: string, buffer: SwitchBuffer, target: CodexChannelTarget | AntigravityTarget) {
    const current = () => !this.stopped && this.switches.get(name) === buffer &&
      (this.targets.get(name)?.target ?? this.agy.get(name)) === target && target.isAlive()
    void buffer.drain(target, current, () => {
      unregisterRuntimeTarget(name, buffer)
      registerRuntimeTarget(target)
      this.switches.delete(name)
    }, async chat => {
      try {
        if(this.platform.resolveReplyTarget(chat) === chat &&
           !await this.platform.send(chat,'⚠️ '+name+'：切换会话后无法核验附件原件，此条未投递，请重新发送。'))return
      } catch { /* do not stall subsequent queued messages on a failed notice */ }
      log('session switch attachment notice failed for '+name)
    }).catch(() => {
      if (this.stopped) return
      // Registration can race the previous delivery's completion. Only a
      // replacement with the exact same verified identity may resume it.
      if ((this.targets.get(name)?.target ?? this.agy.get(name)) !== target) this.resumeHandoff(name)
      if (this.switches.has(name) && !buffer.draining) log(`session switch queue retained for ${name}; recovery required`)
    })
  }

  async sessionSwitch(name: string, action: string, expectedThread?: string, expectedCwd?: string, nextRuntime?:string, holdId?:string): Promise<unknown> {
    return this.serialize(name, async () => {
      const managed = this.targets.get(name)
      const agy=this.agy.get(name),target=managed?.target??agy,reg=managed?.registration??agy?.registration
      const held = this.switches.get(name)
      const owner = held?.state.upgrade
      if (holdId !== undefined && (typeof holdId !== 'string' ||
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(holdId) ||
          !['status','begin','release'].includes(action))) throw Error('invalid hold id')
      // A failed ACP restart can leave a frozen host with no live child to
      // register. Confirm the receipt, not liveness, in that case. Release
      // still requires a live target matching all three identity fields.
      const owned = !!owner && owner.id === holdId && (reg
        ? owner.threadId === reg.threadId && owner.cwd === reg.cwd && owner.runtime === target?.runtime
        : action === 'status' && owner.threadId === expectedThread && owner.cwd === expectedCwd)
      if (action === 'status') return { held: !!held, upgradeProtocol: 1, owned, draining: !!held?.draining,
        threadId: reg?.threadId, cwd: reg?.cwd, alive: target?.isAlive() ?? false, runtime:target?.runtime, model:target?.modelStatus().observed_model, expectedRuntime:this.expected.get(name) }
      if (holdId && (!expectedThread || expectedThread !== reg?.threadId || !expectedCwd ||
          expectedCwd !== reg.cwd || (nextRuntime && nextRuntime !== target?.runtime))) throw Error('upgrade identity mismatch')
      if (held && (owner || holdId) && !owned) throw Error('hold owner mismatch')
      if(nextRuntime&&!['antigravity','codex'].includes(nextRuntime))throw Error('unsupported switch target')
      if(action==='select-offline'){
        if(!nextRuntime||target||targetCount(name)||this.switches.has(name)||!expectedCwd?.startsWith('/'))throw Error('mate is not offline')
        const buffer=new SwitchBuffer(name,join(dirname(this.config.bindingsPath),'session-switches',name+'.json'))
        buffer.state.held=false;buffer.state.expectedRuntime=nextRuntime;buffer.save();this.expected.set(name,nextRuntime)
        return {online:false,expectedRuntime:nextRuntime}
      }
      if(action==='expect'){
        const buffer=this.switches.get(name)
        if(!buffer||!nextRuntime||buffer.draining)throw Error('mate not held')
        buffer.state.expectedRuntime=nextRuntime;buffer.save();this.expected.set(name,nextRuntime);return {}
      }
      if (action === 'begin' || action === 'begin-new') {
        if (this.switches.has(name)) throw new Error('session switch already held; recover before starting another')
        if (action === 'begin-new') {
          if (target || !expectedCwd?.startsWith('/')) throw new Error('first session requires an unregistered mate and absolute cwd')
        } else if(agy){
          if(!nextRuntime||agy.isBusy()||!agy.isAlive()||agy.registration.cwd!==expectedCwd||agy.registration.threadId!==expectedThread)throw Error('source not idle or identity mismatch')
          await agy.freeze()
        } else {
          if (!managed || !managed.target.isAlive() || managed.target.isBusy()) throw new Error('mate is offline or busy')
          if (managed.registration.allowUnpersistedThread) throw new Error('current thread has not persisted; complete its first turn before rotating')
          if (managed.registration.cwd !== expectedCwd) throw new Error('channel workspace mismatch')
          if (expectedThread && managed.registration.threadId !== expectedThread) throw new Error('thread changed before session switch')
          const checked = await managed.client.request('thread/read', { threadId: managed.registration.threadId, includeTurns: false })
          if (checked.thread?.status?.type !== 'idle' || managed.target.isBusy()) throw new Error('mate is not idle')
        }
        const file = join(dirname(this.config.bindingsPath), 'session-switches', `${name}.json`)
        // Never publish an ownerless intermediate hold on disk.
        const upgrade = holdId ? {id:holdId, threadId:expectedThread!, cwd:expectedCwd!, runtime:target!.runtime, released:false} : undefined
        let buffer: SwitchBuffer
        try {
          buffer = new SwitchBuffer(name, file, {upgrade, expectedRuntime:nextRuntime})
        } catch (error) {
          // No durable hold exists. The original ACP generation still owns
          // routing and must not stay frozen on a journal write failure.
          if (agy) {
            try { await agy.unfreeze() }
            catch { throw Error('switch journal failed and ACP thaw was not confirmed; inspect host') }
          }
          throw error
        }
        if(nextRuntime)this.expected.set(name,nextRuntime)
        if (target) unregisterRuntimeTarget(name,target)
        registerRuntimeTarget(buffer)
        this.switches.set(name, buffer)
        return { threadId: reg?.threadId, cwd: reg?.cwd ?? expectedCwd, owned:!!upgrade }
      }
      if (action !== 'release') throw new Error('invalid session switch action')
      const buffer = this.switches.get(name)
      if (!target?.isAlive() || reg?.threadId !== expectedThread || (nextRuntime&&target.runtime!==nextRuntime)) throw new Error('session switch target not ready')
      if (!buffer || buffer.draining) return { released: true, threadId: expectedThread }
      // Keep the buffer visible until all queued messages have been dispatched.
      if(agy)await agy.unfreeze()
      if (owner) {
        owner.released = true
        try { buffer.save() } catch (error) { owner.released = false; throw error }
      }
      this.drain(name, buffer, target)
      return { released: true, threadId: expectedThread }
    })
  }

  register(item: CodexRuntimeRegistration): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('runtime manager stopped'))
    const generation = this.generations.get(item.name) ?? 0
    return this.serialize(item.name, async () => {
      const cancelled = () => this.stopped || (this.generations.get(item.name) ?? 0) !== generation
      if (cancelled()) throw new Error('runtime registration cancelled')
      await this.registerSerial(item, cancelled)
    })
  }

  // A timed-out HTTP caller does not cancel thread/resume. Serialize the whole
  // operation, not just insertion into targets, so retries reuse the result.
  // Different mates have independent queues; a failed attempt never poisons it.
  private serialize<T>(name: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.registrationQueues.get(name) ?? Promise.resolve()
    const result = previous.catch(() => {}).then(operation)
    this.registrationQueues.set(name, result)
    const clear = () => {
      if (this.registrationQueues.get(name) === result) this.registrationQueues.delete(name)
    }
    void result.then(clear, clear)
    return result
  }

  private async registerSerial(item: CodexRuntimeRegistration, cancelled: () => boolean): Promise<void> {
    this.allowed(item.name,'codex')
    if(this.agy.has(item.name))throw Error('another runtime owns mate')
    const current = this.targets.get(item.name)
    if(current?.registration.generation && current.registration.generation!==item.generation && current.target.isAlive())
      throw Error('another runtime generation is active')
    // The Workshop registrar intentionally retries registration whenever its
    // status probe is inconclusive. Treat the App Server endpoint + canonical
    // thread as the runtime identity. Metadata such as threadPath may be absent
    // in one retry and present in the next; replacing the client for that change
    // closes an otherwise healthy WebSocket and aborts an active channel turn.
    if (current && sameRuntimeIdentity(current.registration, item)) {
      if (current.registration.allowUnpersistedThread && !item.allowUnpersistedThread) {
        this.connectingClients.set(item.name, current.client)
        try {
          await current.target.promotePersistedThread()
          if (cancelled()) throw new Error('runtime registration cancelled')
        } finally {
          this.connectingClients.delete(item.name)
        }
        log(`codex target subscribed to persisted thread: ${item.name} (${item.threadId})`)
      }
      current.registration = { ...current.registration, ...item }
      this.resumeHandoff(item.name)
      return
    }
    await this.removeTarget(item.name)
    const client = new AppServerClient({
      endpoint: item.endpoint,
      socketPath: item.socketPath,
      requestTimeoutMs: this.config.requestTimeoutMs,
      serverRequestHandler: request => this.handleServerRequest(request),
    })
    const target = new CodexChannelTarget({
      name: item.name,
      cwd: item.cwd,
      canonicalThreadId: item.threadId,
      canonicalThreadPath: item.threadPath,
      allowUnpersistedThread: item.allowUnpersistedThread,
      platform: this.config.platform,
      supportsOriginals: !!this.platform.sendOriginal,
      externalChatId: this.config.externalChatId,
      client,
      bindings: this.bindings,
      onEvent: (event, source) => this.onEvent(item.name, event, source.meta.chat_id || this.config.externalChatId, source.meta),
    })
    this.connectingClients.set(item.name, client)
    try {
      if (cancelled()) throw new Error('runtime registration cancelled')
      await client.start()
      if (cancelled()) throw new Error('runtime registration cancelled')
      await client.initialize()
      if (cancelled()) throw new Error('runtime registration cancelled')
      await target.connect()
      if (cancelled()) throw new Error('runtime registration cancelled')
      if (!this.switches.has(item.name)) registerRuntimeTarget(target)
      this.targets.set(item.name, { target, client, registration: { ...item } })
      this.resumeHandoff(item.name)
      log(`codex target registered: ${item.name}`)
    } catch (error) {
      target.shutdown()
      await client.stop()
      throw error
    } finally {
      this.connectingClients.delete(item.name)
    }
  }

  unregister(name: string, generation?:string): Promise<boolean> {
    if(generation&&this.targets.get(name)?.registration.generation!==generation)return Promise.resolve(false)
    this.generations.set(name, (this.generations.get(name) ?? 0) + 1)
    // Cancel a slow resume immediately instead of waiting up to ten minutes.
    const cancelling = this.connectingClients.get(name)?.stop() ?? Promise.resolve()
    return this.serialize(name, async () => {
      await cancelling
      return this.removeTarget(name)
    })
  }

  private async removeTarget(name: string): Promise<boolean> {
    const managed = this.targets.get(name)
    if (!managed) return false
    this.targets.delete(name)
    managed.target.shutdown()
    unregisterRuntimeTarget(name, managed.target)
    await managed.client.stop()
    log(`codex target unregistered: ${name}`)
    return true
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const stream of this.streams.values()) stream.preview.abort()
    for(const [name,a] of this.agy){a.closed=true;unregisterRuntimeTarget(name,a)}this.agy.clear()
    const names = new Set([...this.targets.keys(), ...this.registrationQueues.keys()])
    await Promise.all(Array.from(names, name => this.unregister(name)))
    for (const [name, buffer] of this.switches) unregisterRuntimeTarget(name, buffer)
    for (const stream of this.streams.values()) if (stream.timer) clearTimeout(stream.timer)
    this.streams.clear()
  }

  registrations(): Array<{ name: string; alive: boolean; observed_model?: string }> {
    return [...Array.from(this.targets, ([name, managed]) => ({ name, alive: managed.target.isAlive(), ...managed.target.modelStatus() })),
      ...Array.from(this.agy,([name,a])=>({name,alive:a.isAlive(),...a.modelStatus()}))]
  }

  async stageFiles(name: string, chat: string, paths: string[], ref: string, codexOnly = false) {
    const target = this.targets.get(name)?.target ?? (codexOnly ? undefined : this.agy.get(name))
    if (!target?.activeFiles || !target.isAlive()) throw Error('no active owner')
    return target.activeFiles.stage(chat, paths, ref)
  }

  hasActiveDelivery(name: string, replyTarget: string): boolean {
    return !!(this.targets.get(name)?.target.hasActiveDelivery(replyTarget) ||
      this.agy.get(name)?.hasActiveDelivery(replyTarget,this.config.externalChatId))
  }

  private async onEvent(name: string, event: CodexChannelEvent, replyTarget: string, meta: Record<string, string> = {}): Promise<void> {
    // Delivery failures are not model failures. Never feed a transport exception
    // back into the model's error event (which would send another failing reply).
    try {
      await this.deliverEvent(name, event, replyTarget, meta)
    } catch (error) {
      if (event.type !== 'error') counters.repliesFailed++
      log(`channel delivery failed for ${name} (event=${event.type}, kind=${deliveryFailureKind(error)}); model status unchanged`)
      if (event.type === 'final') {
        try {
          const dir = join(dirname(this.config.bindingsPath), 'undelivered')
          mkdirSync(dir, { recursive: true, mode: 0o700 })
          const id = createHash('sha256').update(JSON.stringify([this.config.platform, name, event.turnId])).digest('hex')
          const file = join(dir, `${id}.json`)
          const temp = `${file}.tmp`
          writeFileSync(temp, JSON.stringify({ schema_version: 1, platform: this.config.platform,
            channel: name, turn_id: event.turnId, text: event.text,
            delivery: 'unknown-or-partial', automatic_replay: false }), { mode: 0o600 })
          renameSync(temp, file)
          log(`undelivered final retained (${id}); manual review required before replay`)
        } catch {
          log(`CRITICAL: could not retain undelivered final for ${name}; consult rollout`)
        }
      }
      if (event.type === 'final' || event.type === 'turn-completed' || event.type === 'activity') {
        throw error instanceof DeliveryFailure ? error : new DeliveryFailure('unconfirmed')
      }
    }
  }

  private async deliverEvent(name: string, event: CodexChannelEvent, replyTarget: string, meta: Record<string, string>): Promise<void> {
    // Key by the in-process request, not a chat id (many concurrent turns).
    // An early ACK must not produce a second placeholder on turn/started.
    // Runtime IDs are scoped to a peer: two sessions can use the same turn ID.
    let streamId = 'turnId' in event && event.turnId ? JSON.stringify([name, replyTarget, event.turnId]) : ''
    const wait = this.waiting.get(meta)
    if (event.type === 'withdrawn') {
      // Finish the original preview instead of leaving a permanent "queued"
      // card. The command itself already has a single aggregate receipt.
      if (!wait) return
      this.waiting.delete(meta)
      const stream = this.streams.get(wait.id)
      if (stream && this.platform.finishStream) {
        const error = await this.finishStream(wait.id,stream,'已从等待队列移除，未执行。')
        if (error) throw Error('queue notice delivery failed')
      } else this.streams.delete(wait.id)
      return
    }
    if (wait && event.type !== 'pending' && 'turnId' in event &&
        ['turn-started','error','final','turn-completed'].includes(event.type)) {
      this.waiting.delete(meta)
      const stream = this.streams.get(wait.id)
      if (stream) {
        this.streams.delete(wait.id)
        streamId ||= wait.id
        this.streams.set(streamId, stream)
        if (event.type==='turn-started') stream.timing.started=performance.now()
        if (event.type === 'turn-started' && wait.queued) {
          stream.progress = '正在处理…'
          this.scheduleStreamUpdate(streamId, stream)
        }
      }
    }
    if ((event.type === 'turn-started' || event.type === 'pending') && this.platform.startStream) {
      const id = event.type === 'pending' ? randomUUID() : streamId
      if (this.stopped || this.streams.has(id)) return
      const target = this.platform.resolveReplyTarget(replyTarget)
      if (target) {
        if (event.type === 'pending') this.waiting.set(meta,{id,queued:event.queued})
        const state = event.type === 'pending' && event.queued ? '已排队，等待前一项完成…' : '…'
        const prefix = `**[#${channelNumberOf(name)}-${name}]**\n\n`
        const preview = new AbortController()
        const now=performance.now()
        const stream: ActiveStream = { target, prefix, preview, text: '', handle: Promise.resolve(null), lastUpdate: 0,
          timing: {received:now,started:event.type==='turn-started'?now:undefined} }
        // Attach the rejection handler immediately, even before the first delta.
        stream.handle = Promise.resolve().then(() => this.platform.startStream!(target, prefix + state, {
          signal: preview.signal, prefix, meta,
        })).then(handle => {
          if (handle) stream.timing.ack=performance.now()
          return handle
        }).catch(error => {
          stream.startFailed = true
          log(`channel stream placeholder failed for ${name} (kind=${deliveryFailureKind(error)}); preview suspended; final body will be attempted`)
          return null
        })
        this.streams.set(id, stream)
      }
    } else if (event.type === 'progress') {
      const stream = this.streams.get(streamId)
      if (stream) { stream.progress = event.text; this.scheduleStreamUpdate(streamId, stream) }
    } else if (event.type === 'text-delta') {
      const stream = this.streams.get(streamId)
      if (stream) stream.timing.first ??= performance.now()
      if (stream) { stream.progress = ''; stream.text += event.delta; this.scheduleStreamUpdate(streamId, stream) }
    } else if (event.type === 'final') {
      const finished = performance.now()
      const stream = this.streams.get(streamId)
      const target = stream?.target ?? this.platform.resolveReplyTarget(replyTarget)
      if (!target) throw new Error('no authorized reply target')
      let body = event.text
      let incomplete = false
      if (event.originals) {
        if (stream) { stream.progress = '正在发送原件…'; this.scheduleStreamUpdate(streamId, stream) }
        const {accepted, rejected, unknown} = await sendOriginals(this.platform, target, event.originals)
        incomplete = rejected + unknown > 0
        if (incomplete && !this.platform.sendOriginal) {
          body += '\n\n⚠️ 当前通道仅支持文本，未发送附件。'
        } else if (incomplete) {
          body += '\n\n⚠️ 附件未全部确认：已发送 ' + accepted + '，未发送 ' + rejected +
            '，结果未知 ' + unknown + '。请先核对再补发。'
        } else if (!body.trim()) body = '已发送 ' + accepted + ' 个原件。'
      }
      if (stream && this.platform.finishStream) {
        const error = await this.finishStream(streamId, stream, body)
        if (error) throw new Error(error)
      } else {
        const error = await this.platform.send(target, `**[#${channelNumberOf(name)}-${name}]**\n\n${body}`)
        if (error) throw new Error(error)
      }
      if (incomplete) throw new DeliveryFailure('incomplete')
      if (stream) {
        const {received,started,first,ack}=stream.timing
        this.lastDelivery={
          ack_ms:ack ? Math.round(ack-received) : null,
          queue_ms:started ? Math.round(started-received) : null,
          runtime_ms:started ? Math.round(finished-started) : null,
          first_text_ms:first ? Math.round(first-received) : null,
          delivery_ms:Math.round(performance.now()-finished),
        }
      }
      counters.replies++
      log(`runtime target ${name} replied (turn=${event.turnId})`)
    } else if (event.type === 'activity') {
      const target = this.platform.resolveReplyTarget(replyTarget)
      if (!target || await this.platform.send(target, `**[#${channelNumberOf(name)}-${name}]**\n\n${event.text}`)) {
        throw new Error('activity delivery failed')
      }
    } else if (event.type === 'approval') {
      const target = this.platform.resolveReplyTarget(replyTarget)
      if (target) {
        const action = describeApproval(event.request)
        await this.platform.send(target, `⚠️ ${name} requests approval ${event.requestId}: ${action}\nReply with \`to ${name}: /approve ${event.requestId}\` or \`to ${name}: /deny ${event.requestId}\`.`)
      }
    } else if (event.type === 'error') {
      const engine=this.agy.has(name)?'Antigravity':'Codex'
      const reason = runtimeFailureReason(event.error)
      const notice = event.notice || reason
      log(`${engine} target ${name} failed: ${reason}`)
      counters.repliesFailed++
      const stream = streamId ? this.streams.get(streamId) : undefined
      if (stream && this.platform.finishStream) {
        const suffix = (stream.text ? '\n\n' : '') + `⚠️ ${engine} turn failed: ${notice}`
        const streamError = await this.finishStream(streamId, stream, `${stream.text}${suffix}`)
          .catch(error => error?.message ?? String(error))
        if (!streamError) return
        // finishStream may already have sent a body after placeholder failure.
        // Its outcome can be ambiguous: never issue a second body send.
        throw new Error('channel error response delivery failed')
      }
      const target = this.platform.resolveReplyTarget(replyTarget)
      if (!target || await this.platform.send(target, `⚠️ ${name}: ${engine} turn failed: ${notice}`)) {
        throw new Error('channel error response delivery failed')
      }
    } else if (event.type === 'turn-completed') {
      // A completed/interrupted/failed turn is not guaranteed to contain an
      // agent-message delta. Close any placeholder stream so Lark never leaves
      // a permanent "Generating response…" card behind.
      const stream = this.streams.get(streamId)
      const failed = event.status !== 'completed'
      const notice = event.notice || completionNotice(event.status)
      if (stream && this.platform.finishStream) {
        const text = failed ? notice : stream.text || notice
        const error = await this.finishStream(streamId, stream, text)
        if (error) throw new Error(error)
        if (!failed) counters.replies++
        else if (!event.operatorCancelled) counters.repliesFailed++
        log(`codex target ${name} closed empty stream (turn=${event.turnId}, status=${event.status})`)
      } else if (failed) {
        const target = this.platform.resolveReplyTarget(replyTarget)
        if (!target || await this.platform.send(target, notice)) throw Error('status delivery failed')
        if (!event.operatorCancelled) counters.repliesFailed++
      }
    }
  }

  private async finishStream(turnId: string, stream: ActiveStream, text: string): Promise<string | null> {
    try {
      stream.preview.abort()
      if (stream.timer) clearTimeout(stream.timer)
      if (stream.update) await stream.update
      const handle = await stream.handle
      // Only the placeholder was attempted, never the answer. Even when its
      // outcome is unknown, a separate body send cannot duplicate the answer.
      // Do not apply this fallback to failed final edits or multipart sends.
      if (stream.startFailed) return await this.platform.send(stream.target, `${stream.prefix}${text}`)
      return await this.platform.finishStream!(handle, `${stream.prefix}${text}`)
    } finally {
      this.streams.delete(turnId)
    }
  }

  private scheduleStreamUpdate(turnId: string, stream: ActiveStream): void {
    if (!this.platform.updateStream || stream.startFailed || stream.timer || stream.update) return
    const delay = Math.max(0, 750 - (Date.now() - stream.lastUpdate))
    stream.timer = setTimeout(() => {
      stream.timer = undefined
      const current = this.streams.get(turnId)
      if (!current || !this.platform.updateStream) return
      current.update = (async () => {
        const handle = await current.handle
        if (current.startFailed) return
        const error = await this.platform.updateStream!(handle, current.prefix + current.text +
          (current.progress ? '\n' + current.progress : ''))
        current.lastUpdate = Date.now()
        if (error) log('channel stream preview update failed; final delivery will still be attempted')
      })().catch(() => {
        current.lastUpdate = Date.now()
        log('channel stream preview update threw; final delivery will still be attempted')
      }).finally(() => { current.update = undefined })
    }, delay)
    stream.timer.unref()
  }

  private async handleServerRequest(request: Record<string, any>): Promise<unknown> {
    const threadId = String(request.params?.threadId ?? '')
    const managed = Array.from(this.targets.values()).find(candidate => candidate.target.ownsThread(threadId))
    if (!managed) throw new Error(`approval request for unknown Codex thread: ${threadId}`)
    return managed.target.requestApproval(request)
  }
}

// Never log raw transport errors: URLs can contain bot tokens or webhooks.
export function deliveryFailureKind(error: any): string {
  const code = Number(error?.error_code ?? error?.response?.error_code)
  if (Number.isInteger(code) && code >= 400 && code <= 599) return `api-${code}`
  if (error?.name === 'HttpError' || /Network request|ECONNRESET|ETIMEDOUT|fetch failed/i.test(String(error?.message ?? ''))) return 'network-unknown-outcome'
  return 'unknown'
}

function completionNotice(status: string): string {
  if (status === 'interrupted') return 'Codex turn interrupted.'
  if (status === 'failed') return 'Codex turn failed without a text response.'
  return 'Codex completed without a text response.'
}

function sameRuntimeIdentity(left: CodexRuntimeRegistration, right: CodexRuntimeRegistration): boolean {
  return left.name === right.name && left.cwd === right.cwd && left.endpoint === right.endpoint &&
    left.socketPath === right.socketPath && left.threadId === right.threadId
}

export function describeApproval(request: Record<string, any>): string {
  const params = request.params ?? {}
  if (typeof params.command === 'string' && params.command.trim()) return params.command.trim()
  if (typeof params.reason === 'string' && params.reason.trim()) return params.reason.trim()
  if (params.permissions) return `permissions: ${JSON.stringify(params.permissions)}`
  if (typeof params.grantRoot === 'string' && params.grantRoot) return `write access: ${params.grantRoot}`
  const method = String(request.method ?? '')
  if (method.includes('fileChange')) return 'apply file changes'
  if (method.includes('commandExecution')) return 'execute command'
  if (method.includes('permissions')) return 'change permissions'
  return 'requested action'
}
