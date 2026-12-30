import { CodexMessageTooLarge, type AppServerClient } from './app-server-client.ts'
import { readBoundTurn, TurnLookupUnsupported } from './turn-reader.ts'
import { ownerTurn, TurnFiles, type Batch } from '../outbound.ts'
import {beginWorkflow} from '../../../../shared/ops/workflows/daily-brief.mjs'
import {dirname,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {existsSync} from 'node:fs'
import {projected} from '../copyparty.ts'
import {stageTelegramOriginals} from '../telegram-workspace-files.ts'
import { BindingStore, type ChannelBinding, type ChannelPlatform } from '../bindings.ts'
import { counters } from '../counters.ts'
import { TurnQueue, type TurnCommand, type TurnControl } from '../turn-queue.ts'
import { DeliveryFailure, type RuntimeTarget, type RuntimeTargetMessage } from '../targets.ts'

export type CodexChannelEvent =
  | { type: 'withdrawn' }
  | { type: 'pending'; queued: boolean }
  | { type: 'turn-started'; threadId: string; turnId: string }
  | { type: 'text-delta'; threadId: string; turnId: string; delta: string }
  | { type: 'approval'; threadId: string; turnId: string; requestId: number; request: Record<string, any> }
  | { type: 'activity'; text: string }
  | { type: 'progress'; threadId: string; turnId: string; text: string }
  | { type: 'final'; threadId: string; turnId: string; text: string; originals?: Batch }
  | { type: 'error'; threadId?: string; turnId?: string; error: Error; notice?: string }
  | { type: 'turn-completed'; threadId: string; turnId: string; status: string; notice?: string; operatorCancelled?: boolean }

export interface CodexChannelTargetOptions {
  name: string
  platform: ChannelPlatform
  supportsOriginals?: boolean
  externalChatId: string
  externalThreadId?: string
  cwd: string
  canonicalThreadId?: string
  canonicalThreadPath?: string
  allowUnpersistedThread?: boolean
  client: AppServerClient
  bindings: BindingStore
  onEvent: (event: CodexChannelEvent, source: RuntimeTargetMessage) => void | Promise<void>
  now?: () => Date
  turnInactivityTimeoutMs?: number
  completionPollIntervalMs?: number
  completionNotificationGraceMs?: number
  transportRecoveryTimeoutMs?: number
  threadResumeTimeoutMs?: number
  turnStartTimeoutMs?: number
}

type CodexUserInput =
  | { type: 'text'; text: string; text_elements: [] }
  | { type: 'localImage'; path: string }

const IMAGE_EXTENSIONS = /\.(?:avif|bmp|gif|heic|heif|jpe?g|png|webp)$/i
const DANGER_FULL_ACCESS = { type: 'dangerFullAccess' } as const

function messageItemBoundary(left: string, right: string): string {
  const trailingNewlines = left.match(/\n*$/)?.[0].length ?? 0
  const leadingNewlines = right.match(/^\n*/)?.[0].length ?? 0
  return '\n'.repeat(Math.max(0, 2 - trailingNewlines - leadingNewlines))
}

/** Map a platform message to the current Codex App Server UserInput schema. */
export function buildCodexTurnInput(source: RuntimeTargetMessage,platform?:ChannelPlatform): CodexUserInput[] {
  const attachments = source.attachments?.length
    ? source.attachments
    : source.meta.attachment_path?.trim()
      ? [{ path: source.meta.attachment_path.trim(), kind: source.meta.attachment_kind?.trim() ?? '' }]
      : []
  const originals = platform === 'telegram' || platform === 'whatsapp'
  const files = originals||projected(attachments)?attachments:attachments.filter(({ path, kind }) => {
    const normalizedKind = kind.toLowerCase()
    return !(normalizedKind === 'photo' || normalizedKind === 'image' || normalizedKind === 'sticker' || IMAGE_EXTENSIONS.test(path))
  })
  // App Server exposes a first-class localImage input but no generic local-file
  // input. Include the downloaded path for other attachment types so Codex can
  // inspect them with its normal filesystem tools.
  const fileNote = files.length === 1
    ? `\n\nLocal attachment path: ${files[0].path}`
    : files.length > 1
      ? `\n\nLocal attachment paths (ordered):\n${files.map((file, i) => `${i + 1}. ${file.path}`).join('\n')}`
    : ''
  const text = `${source.content}${fileNote}`
  const input: CodexUserInput[] = [{ type: 'text', text, text_elements: [] }]
  for (const attachment of attachments) {
    const kind = attachment.kind.toLowerCase()
    // Telegram documents and stickers can contain arbitrary bytes (including
    // animated/video stickers). Never make delivery depend on an image decoder.
    if (kind === 'photo' || kind === 'image' || (!originals && (kind === 'sticker' || IMAGE_EXTENSIONS.test(attachment.path)))) {
      input.push({ type: 'localImage', path: attachment.path })
    }
  }
  return input
}

interface PendingApproval {
  turnId: string
  resolve: (decision: { decision: 'accept' | 'decline' }) => void
  timer: NodeJS.Timeout
}

export class CodexChannelTarget implements RuntimeTarget {
  readonly runtime = 'codex'
  readonly name: string
  private readonly options: CodexChannelTargetOptions
  private binding?: ChannelBinding
  private readonly queue: TurnQueue
  private activeTurnId?: string
  private activeSource?: RuntimeTargetMessage
  activeFiles?: TurnFiles
  private connected = false
  private primedThread?: string
  private nextApprovalId = 1
  private threadBusy = false
  private busyTurnId?: string
  private threadRevision = 0
  private lastStartRevision = -1
  private observing = false
  private shuttingDown = false
  private readonly idleWaiters = new Set<() => void>()
  private readonly pendingApprovals = new Map<number, PendingApproval>()

  constructor(options: CodexChannelTargetOptions) {
    this.options = options
    this.queue = new TurnQueue((source,control) => this.runTurn(source,control),options.onEvent)
    this.name = options.name
    this.binding = options.bindings.find({
      channelName: options.name,
      platform: options.platform,
      externalChatId: options.externalChatId,
      externalThreadId: options.externalThreadId,
    })
    if (options.canonicalThreadId) {
      const timestamp = (options.now ?? (() => new Date()))().toISOString()
      this.binding = {
        channelName: this.name,
        platform: options.platform,
        externalChatId: options.externalChatId,
        externalThreadId: options.externalThreadId,
        runtime: 'codex',
        runtimeSessionId: options.canonicalThreadId,
        runtimeSessionPath: options.canonicalThreadPath || undefined,
        cwd: options.cwd,
        createdAt: this.binding?.runtimeSessionId === options.canonicalThreadId ? this.binding.createdAt : timestamp,
        updatedAt: timestamp,
      }
      options.bindings.put(this.binding)
    }
  }

  isAlive(): boolean { return this.connected && this.options.client.running }

  private observedModel?: string

  // Last model reported by App Server at start/resume; telemetry, never an override.
  modelStatus(): { observed_model?: string } {
    return { observed_model: this.observedModel }
  }

  private observeModel(response: any): void {
    this.observedModel = response.model ?? response.thread?.model ?? undefined
  }

  /** True only while this target is processing a Channel-owned delivery for replyTarget. */
  hasActiveDelivery(replyTarget: string): boolean {
    return this.activeSource?.meta.chat_id === replyTarget
  }

  isBusy(): boolean { return this.queue.busy || this.threadBusy || !!this.activeTurnId }

  shutdown(): void {
    this.shuttingDown = true
    this.connected = false
    if (this.observing) this.options.client.off('notification', this.observeThreadState)
    this.observing = false
    this.markThreadIdle()
    for (const [requestId, pending] of this.pendingApprovals) {
      clearTimeout(pending.timer)
      pending.resolve({ decision: 'decline' })
      this.pendingApprovals.delete(requestId)
    }
  }

  async connect(): Promise<void> {
    this.shuttingDown = false
    if (!this.options.client.running) {
      await this.options.client.start()
      await this.options.client.initialize()
    }
    if (!this.observing) {
      this.options.client.on('notification', this.observeThreadState)
      this.observing = true
    }
    if (this.binding && !this.options.allowUnpersistedThread) {
      const revision = this.threadRevision
      const resumed = await this.resume(this.binding)
      if (revision === this.threadRevision) this.observeResume(resumed.thread)
      this.observeModel(resumed)
    }
    this.connected = true
  }

  private async resume(binding: ChannelBinding, remaining = Infinity) {
    const threadId = binding.runtimeSessionId
    const resumed = await this.options.client.request('thread/resume', {
      threadId, excludeTurns: true, approvalPolicy: 'never', sandbox: 'danger-full-access',
    }, Math.min(this.options.threadResumeTimeoutMs ?? 10 * 60_000, remaining))
    if (resumed?.thread?.id !== threadId) throw new Error('Unexpected resumed Codex thread')
    return resumed
  }

  /**
   * A brand-new TUI thread is registered before its rollout exists, so the
   * initial connection cannot thread/resume. Once Workshop observes that the
   * thread has become resumable, subscribe this already-live client without
   * replacing it. App Server sends turn/delta notifications only to clients
   * that resumed the thread; polling alone can recover the final text but
   * cannot provide editable Telegram streaming.
   */
  async promotePersistedThread(): Promise<void> {
    if (!this.options.allowUnpersistedThread || !this.binding) return
    const revision = this.threadRevision
    const resumed = await this.resume(this.binding)
    if (revision === this.threadRevision) this.observeResume(resumed.thread)
    this.observeModel(resumed)
    this.options.allowUnpersistedThread = false
  }

  deliver(message: RuntimeTargetMessage): Promise<void> {
    const approval = message.content.trim().match(/^\/(approve|deny)\s+(\d+)$/i)
    if (approval) return this.answerApproval(Number(approval[2]), approval[1].toLowerCase() === 'approve', message)
    return this.queue.add(message,this.options.platform,this.threadBusy)
  }

  controlTurn(command: TurnCommand, source: RuntimeTargetMessage) {
    return this.queue.control(command,source,this.options.platform)
  }

  ownsThread(threadId: string): boolean {
    return this.binding?.runtimeSessionId === threadId
  }

  async requestApproval(request: Record<string, any>): Promise<unknown> {
    const threadId = String(request.params?.threadId ?? '')
    const turnId = String(request.params?.turnId ?? '')
    const requestId = this.nextApprovalId++
    if (!this.ownsThread(threadId) || !turnId || !this.activeSource) {
      throw new Error('approval request does not match an active Codex turn')
    }
    await this.options.onEvent({ type: 'approval', threadId, turnId, requestId, request }, this.activeSource)
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(requestId)
        resolve({ decision: 'decline' })
      }, 5 * 60_000)
      timer.unref()
      this.pendingApprovals.set(requestId, { turnId, resolve, timer })
    })
  }

  async interrupt(): Promise<boolean> {
    if (!this.binding || !this.activeTurnId) return false
    await this.options.client.request('turn/interrupt', {
      threadId: this.binding.runtimeSessionId,
      turnId: this.activeTurnId,
    })
    return true
  }

  private async ensureBinding(): Promise<ChannelBinding> {
    if (this.binding) return this.binding
    const started = await this.options.client.request('thread/start', {
      cwd: this.options.cwd,
      ephemeral: false,
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
    })
    this.observeModel(started)
    const timestamp = (this.options.now ?? (() => new Date()))().toISOString()
    this.binding = {
      channelName: this.name,
      platform: this.options.platform,
      externalChatId: this.options.externalChatId,
      externalThreadId: this.options.externalThreadId,
      runtime: 'codex',
      runtimeSessionId: started.thread.id,
      runtimeSessionPath: started.thread.path ?? undefined,
      cwd: this.options.cwd,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    this.options.bindings.put(this.binding)
    return this.binding
  }

  private async runTurn(source: RuntimeTargetMessage, control: TurnControl): Promise<void> {
    let binding: ChannelBinding | undefined
    let turnId: string | undefined
    let failCompleted: ((error: Error) => void) | undefined
    try {
      if (!this.connected || !this.options.client.running) await this.connect()
      binding = await this.ensureBinding()
      await this.waitUntilThreadIdle(control.signal)
      control.signal.throwIfAborted()
      if(this.options.platform==='telegram' || this.options.platform==='whatsapp'){
        const files=source.attachments?.length?source.attachments:source.meta.attachment_path?[{path:source.meta.attachment_path,kind:source.meta.attachment_kind||'file'}]:[]
        if(files.length&&!projected(files))source={...source,attachments:await stageTelegramOriginals(join(dirname(this.options.bindings.filePath),'attachments'),binding.cwd,this.name,files)}
      }
      const owner = ownerTurn(this.options.platform, source)
      if (owner && this.options.supportsOriginals === true && this.primedThread !== binding.runtimeSessionId) {
        // A surviving stdio relay can still hold a dead HTTP session after a
        // Channel replacement. Let a safe read renegotiate it before any write.
        // Never reload other servers, replay a message or gate model access.
        try {
          await this.options.client.request('mcpServer/tool/call', {
            threadId:binding.runtimeSessionId, server:this.options.platform + '-channel',
            tool:'list_channels', arguments:{},
          }, 1000)
        } catch { /* optional on older app servers */ }
        this.primedThread = binding.runtimeSessionId
        // A console turn may have started while the read was in flight.
        await this.waitUntilThreadIdle(control.signal)
      }
      control.signal.throwIfAborted()
      this.activeSource = source
      if (owner && this.options.supportsOriginals !== false) this.activeFiles = new TurnFiles(source, binding.cwd, binding.runtimeSessionId)
      const images = new Map<string, string | null>()
      let generationFailed = false
      const remember = (item: any) => {
        if (!owner || item?.type !== 'imageGeneration' || typeof item.id !== 'string') return
        if (item.status === 'failed' || item.status === 'cancelled' || item.status === 'canceled') {
          // Both item/completed and the terminal turn can report the same attempt.
          // An attempt that never produced a file is not an attachment, nor
          // should it use a slot needed by a later successful generation.
          if (!generationFailed) counters.codexImageFailureTurns++
          generationFailed = true
          if (!item.savedPath && !images.has(item.id)) return
        }
        if (images.size > 5 && !images.has(item.id)) return
        // Only a successful terminal snapshot may reuse an earlier path.
        // A failed/cancelled item explicitly revokes that candidate.
        const path = this.activeFiles && item.status === 'completed'
          ? item.savedPath ?? images.get(item.id) : null
        images.set(item.id, typeof path === 'string' && path.length ? path : null)
      }
      const workflow = source.attachments?.length || source.meta.attachment_path ? null :
        beginWorkflow(source.content, {scheduled: source.meta.source === 'cron', trusted: true})
      const request = workflow ? {...source, content: workflow.prompt + '\n' + workflow.guide} : source
      let text = ''
      let lastAgentMessageItemId = ''
      let completedMessage: {text: string; phase?: string} | undefined
      const rememberMessage = (item: any) => {
        if (item?.type !== 'agentMessage' || typeof item.text !== 'string' ||
            (!item.text.trim() && item.phase !== 'final_answer')) return
        if (completedMessage?.phase !== 'final_answer' || item.phase === 'final_answer')
          completedMessage = {text:item.text, phase:item.phase}
      }
      let lastNotificationAt = Date.now()
      let completionSettled = false
      let recovering = false
      // App Server can notify before acknowledging turn/start. Only the
      // response identifies our turn; a delayed TUI notification does not.
      const early: any[] = []
      let replayEarly: () => void = () => {}
      let resolveCompleted!: (value: any) => void
      const completed = new Promise<any>((resolve, reject) => {
        let timer: NodeJS.Timeout
        const armInactivityTimer = () => {
          clearTimeout(timer)
          timer = setTimeout(() => {
            fail(new Error('Codex turn produced no activity before the inactivity timeout'))
          }, this.options.turnInactivityTimeoutMs ?? 60 * 60_000)
          timer.unref()
        }
        const cleanup = () => {
          this.options.client.off('notification', onNotification)
          this.options.client.off('exit', onExit)
          this.options.client.off('transport-close', onTransportClose)
          clearTimeout(timer)
        }
        const finish = (value: any) => {
          if (completionSettled) return
          completionSettled = true
          cleanup()
          resolve(value)
        }
        const fail = (error: Error) => {
          if (completionSettled) return
          completionSettled = true
          cleanup()
          reject(error)
        }
        failCompleted = fail
        resolveCompleted = finish
        const onExit = () => {
          this.connected = false
          fail(new Error('Codex App Server exited during an active turn'))
        }
        const onTransportClose = (event?: {error?: Error; stopped?: boolean}) => {
          this.connected = false
          if (event?.error instanceof CodexMessageTooLarge) return fail(event.error)
          if (event?.stopped || this.shuttingDown || !this.options.client.reconnectable) {
            fail(new Error('Codex App Server connection was lost during an active turn'))
            return
          }
          if (recovering || completionSettled) return
          recovering = true
          void this.recoverActiveTurn(binding!, turnId, () => completionSettled).then(recovered => {
            recovering = false
            if (completionSettled) return
            if (recovered) {
              finish({ turn: recovered, text: finalAgentText(recovered) || text })
            } else if (!this.connected) {
              onTransportClose()
            }
          }, error => {
            if (error instanceof CodexMessageTooLarge || error instanceof TurnLookupUnsupported) return fail(error)
            fail(new Error('Codex App Server connection was lost during an active turn', { cause: error }))
          })
        }
        const onNotification = (message: any) => {
          const params = message.params ?? {}
          if (params.threadId !== binding!.runtimeSessionId) return
          const eventTurnId = params.turnId ?? params.turn?.id
          if (!turnId) {
            if (eventTurnId && ['turn/started','turn/completed','item/agentMessage/delta','item/completed','item/started'].includes(message.method)) {
              if (early.length >= 512) return fail(Error('Too many notifications before turn/start'))
              early.push(message)
            }
            return
          }
          if (eventTurnId && eventTurnId !== turnId) return
          if (message.method === 'turn/started' || message.method === 'turn/completed') {
            if (params.turn?.id !== turnId) return
          } else if (message.method === 'item/agentMessage/delta' && eventTurnId !== turnId) return
          // A Codex turn may legitimately run for hours. Any notification for
          // this turn proves that it is still making progress, so only fail on
          // prolonged inactivity rather than total wall-clock duration.
          if (!turnId || !eventTurnId || eventTurnId === turnId) {
            lastNotificationAt = Date.now()
            armInactivityTimer()
          }
          if (eventTurnId === turnId && message.method === 'item/completed' && params.item?.type === 'agentMessage') {
            rememberMessage(params.item)
          } else if (turnId && turnId === eventTurnId && params.item?.type === 'imageGeneration') {
            if (message.method === 'item/completed') remember(params.item)
            if (message.method === 'item/started' && this.activeFiles)
              void this.options.onEvent({type:'progress',threadId:binding!.runtimeSessionId,turnId,text:'正在生成图片…'},source)
          } else if (message.method === 'item/agentMessage/delta') {
            const itemId = String(params.itemId ?? '')
            const rawDelta = String(params.delta ?? '')
            // A turn can contain several assistant messages (for example,
            // commentary updates followed by the final answer). Delta text has
            // no separator of its own, so preserve the App Server item boundary
            // instead of concatenating independent messages into one paragraph.
            // Some App Server versions omit turn.items on completion. Keep
            // only the latest message for a report, never an earlier draft.
            if (workflow && itemId && lastAgentMessageItemId && itemId !== lastAgentMessageItemId) text = ''
            const separator = text && itemId && lastAgentMessageItemId && itemId !== lastAgentMessageItemId
              ? messageItemBoundary(text, rawDelta)
              : ''
            const delta = `${separator}${rawDelta}`
            text += delta
            if (itemId) lastAgentMessageItemId = itemId
            if (!workflow) void this.options.onEvent({ type: 'text-delta', threadId: binding!.runtimeSessionId, turnId: eventTurnId, delta }, source)
          } else if (message.method === 'turn/completed') {
            finish({ turn: params.turn, text })
          }
        }
        replayEarly = () => {
          for (const event of early) {
            if (completionSettled) break
            onNotification(event)
          }
          early.length = 0
        }
        this.options.client.on('notification', onNotification)
        this.options.client.once('exit', onExit)
        this.options.client.on('transport-close', onTransportClose)
        armInactivityTimer()
      })
      // `turn/start` and the completion watcher can reject from the same
      // transport close. Mark the watcher handled immediately so a rejected
      // start request cannot leave a second, orphaned rejection behind.
      void completed.catch(() => {})
      const input = buildCodexTurnInput(request,this.options.platform)
      if (this.activeFiles && !workflow) input.push({type:'text', text_elements:[],
        text: this.activeFiles.guide()})
      const started = await this.options.client.request('turn/start', {
        threadId: binding.runtimeSessionId,
        input,
        approvalPolicy: 'never',
        sandboxPolicy: DANGER_FULL_ACCESS,
      }, this.options.turnStartTimeoutMs ?? 10 * 60_000)
      if (typeof started?.turn?.id !== 'string' || !started.turn.id) throw Error('Missing accepted Codex turn ID')
      turnId = started.turn.id
      this.activeTurnId = turnId
      this.persistActiveTurn(binding, turnId)
      // The start response is authoritative even when the optional notification
      // arrives late or never arrives. Bind the queued preview before any deltas.
      if (!completionSettled) void this.options.onEvent({type:'turn-started',threadId:binding.runtimeSessionId,turnId},source)
      replayEarly()
      control.onStop(() => {
        if (completionSettled) return
        // Capture the exact accepted ID. Never retry against the next turn.
        void this.options.client.request('turn/interrupt', {
          threadId: binding!.runtimeSessionId, turnId,
        }, 5000).catch(async () => {
          if (!completionSettled) await this.options.onEvent({
            type:'activity', text:'停止请求未确认，未重试。请用 /queue 核对。',
          },source)
        }).catch(()=>{})
      })
      void this.pollTurnCompletion(binding, turnId, () => completionSettled, () => lastNotificationAt, () => recovering).then(turn => {
        if (turn) resolveCompleted({ turn, text: finalAgentText(turn) || text })
      }).catch(error => failCompleted?.(error))
      const result = await completed
      control.finished = true
      if (result.turn?.id !== turnId) throw Error('Mismatched Codex turn result')
      if (result.turn.status !== 'completed') {
        this.activeFiles = undefined
        await this.options.onEvent({type:'turn-completed', threadId:binding.runtimeSessionId, turnId, status:result.turn.status,
          operatorCancelled:control.signal.aborted && result.turn.status==='interrupted'},source)
        if (workflow || source.meta.source === 'cron') throw new DeliveryFailure('incomplete')
        return
      }
      for (const item of result.turn.items ?? []) {
        rememberMessage(item)
        remember(item)
      }
      // A commentary delta isn't the answer. The final item can arrive without
      // any delta, either on item/completed or only in the terminal snapshot.
      // Preserve paragraph boundaries for older, unphased streams.
      const streamed: string = result.text || ''
      const message = completedMessage
      const finalText = workflow ? workflow.finish(message?.phase === 'commentary' ? '' : message?.text ?? streamed) :
        message?.phase === 'final_answer' ? message.text :
        message?.phase === 'commentary' ? '' :
        message && !streamed.endsWith(message.text) ? message.text : streamed
      // An App Server final may have no Stop hook. Both observers use the
      // native turn id; a missing/failed optional KB never retries delivery.
      if (!source.meta.source && result.turn.status === 'completed' && finalText && process.env.KA_HOME) {
        const module = join(process.env.KA_HOME, 'kb/core/dist/capture-turn-cli.js')
        if (existsSync(module)) {
          try {
            const {recordTurn} = await import(pathToFileURL(module).href)
            await recordTurn({mate:this.name, source:'codex', session:binding.runtimeSessionId, turn:turnId,
              user:source.content, assistant:message?.text || finalText})
          } catch { console.warn('[ka] KB capture failed; check ka kb capture status') }
        }
      }
      let originals: Batch | undefined
      if (this.activeFiles && result.turn.status === 'completed' && result.turn.id === turnId) {
        const batch = await this.activeFiles.finish(binding.runtimeSessionId, [...images.values()])
        if (batch.files.length || batch.rejected) originals = batch
      } else if (images.size) {
        originals = {files: [], rejected: images.size}
      }
      this.activeFiles = undefined
      if (generationFailed && !originals) {
        // A genuine generation failure is not a rejected upload. Close the
        // preview once, preserving any final explanation from the model.
        const notice = [finalText.trim(), '⚠️ 图片生成未完成，本轮没有可发送的原件。'].filter(Boolean).join('\n\n')
        await this.options.onEvent({type:'turn-completed', threadId:binding.runtimeSessionId,
          turnId, status:'incomplete', notice},source)
        throw new DeliveryFailure('incomplete')
      }
      if (!finalText.trim() && !originals) {
        // A preview in the Codex UI is not an attachment in the channel.
        await this.options.onEvent({type:'turn-completed', threadId:binding.runtimeSessionId, turnId,
          status:'incomplete', notice:'Codex completed without a text response. 本轮未收到可发送的正文或附件。'},source)
        throw new DeliveryFailure('incomplete')
      }
      await this.options.onEvent({ type: 'final', threadId: binding.runtimeSessionId,
        turnId, text: finalText, ...(originals ? {originals} : {}) }, source)
      await this.options.onEvent({ type: 'turn-completed', threadId: binding.runtimeSessionId, turnId, status: result.turn.status }, source)
      if (source.meta.source === 'cron' && (result.turn.status !== 'completed' || !finalText.trim())) {
        throw new DeliveryFailure('incomplete')
      }
    } catch (error: any) {
      control.finished = true
      if (control.signal.aborted && error === control.signal.reason) {
        await this.options.onEvent({type:'withdrawn'},source)
        return
      }
      if (error instanceof DeliveryFailure) throw error
      // A timed-out JSON-RPC mutation can still be accepted by App Server
      // later. Detach this delivery's watcher before that late turn emits
      // notifications, otherwise stale listeners duplicate every streamed
      // delta handled by the next delivery.
      failCompleted?.(error)
      await this.options.onEvent({ type: 'error', threadId: binding?.runtimeSessionId, turnId, error }, source)
      throw error
    } finally {
      for (const [key,pending] of this.pendingApprovals) {
        if (pending.turnId !== turnId) continue
        clearTimeout(pending.timer)
        pending.resolve({decision:'decline'})
        this.pendingApprovals.delete(key)
      }
      this.activeTurnId = undefined
      this.activeSource = undefined
      this.activeFiles = undefined
      if (binding) this.persistActiveTurn(binding, undefined)
    }
  }

  private async pollTurnCompletion(binding: ChannelBinding, turnId: string, stopped: () => boolean,
    lastNotificationAt: () => number, recovering: () => boolean): Promise<any | undefined> {
    // Notifications own completion. Only poll after a quiet interval, and
    // never compete with the reconnect path for the same turn.
    const interval = this.options.completionPollIntervalMs ?? 10_000
    const blocked = () => stopped() || this.shuttingDown || recovering()
    let lastPollAt = 0
    let lastIdentityCheck = Date.now()
    while (!stopped() && !this.shuttingDown) {
      const baseline = Math.max(lastNotificationAt(), lastPollAt)
      const delay = Math.max(1, interval - (Date.now() - baseline))
      await new Promise(resolve => setTimeout(resolve, delay))
      lastPollAt = Date.now()
      if (blocked() || lastPollAt - lastNotificationAt() < interval) continue
      const revision = this.threadRevision
      try {
        // An active status alone can't distinguish a silent takeover by a
        // later TUI turn. Periodically verify identity even without events.
        const skipActive = (!this.busyTurnId || this.busyTurnId === turnId) &&
          lastPollAt - lastIdentityCheck < 60_000
        if (!skipActive) lastIdentityCheck = lastPollAt
        const result = await readBoundTurn(this.options.client, binding.runtimeSessionId, turnId,
          blocked, lastPollAt + 30_000, skipActive)
        if (!result?.turn || blocked() || result.turn.status === 'inProgress') continue
        this.reconcileCompletion(result.thread, turnId, revision)
        // A persisted turn can beat queued deltas. Let the normal stream win.
        await new Promise(resolve => setTimeout(resolve, this.options.completionNotificationGraceMs ?? 1_500))
        if (!blocked()) return result.turn
      } catch (error) {
        if (error instanceof CodexMessageTooLarge) throw error
        if (error instanceof TurnLookupUnsupported) {
          await new Promise(resolve => setTimeout(resolve, this.options.completionNotificationGraceMs ?? 1_500))
          if (!blocked()) throw error
        }
        // A transient read failure isn't evidence that the turn failed.
      } finally {
        lastPollAt = Date.now()
      }
    }
    return undefined
  }

  private async recoverActiveTurn(binding: ChannelBinding, turnId: string | undefined,
    stopped: () => boolean): Promise<any | undefined> {
    if (!turnId) throw new Error('active Codex turn id was not recorded')
    const deadline = Date.now() + (this.options.transportRecoveryTimeoutMs ?? 60_000)
    const done = () => stopped() || this.shuttingDown || Date.now() >= deadline
    let lastError: unknown
    let attempt = 0
    while (!done()) {
      try {
        if (!this.connected) {
          await this.options.client.reconnect()
          if (done()) break
          const resumed = await this.resume(binding, Math.max(1, deadline - Date.now()))
          if (done()) break
          this.observeModel(resumed)
          this.connected = true
        }
        const revision = this.threadRevision
        const result = await readBoundTurn(this.options.client, binding.runtimeSessionId, turnId, done, deadline)
        if (!result || !this.connected) throw new Error('Active turn unavailable after reconnect')
        if (!result.turn || result.turn.status === 'inProgress') return undefined
        this.reconcileCompletion(result.thread, turnId, revision)
        return result.turn
      } catch (error) {
        if (error instanceof CodexMessageTooLarge || error instanceof TurnLookupUnsupported) throw error
        lastError = error
        attempt++
        if (done()) break
        await new Promise(resolve => setTimeout(resolve, Math.min(250 * attempt, 2_000, deadline - Date.now())))
      }
    }
    throw new Error('Codex App Server did not recover within the transport recovery window', { cause: lastError })
  }

  private async answerApproval(requestId: number, accept: boolean, source: RuntimeTargetMessage): Promise<void> {
    const pending = this.pendingApprovals.get(requestId)
    if (!pending || pending.turnId !== this.activeTurnId) {
      await this.options.onEvent({ type: 'activity', text: `Approval ${requestId} is not pending.` }, source)
      return
    }
    this.pendingApprovals.delete(requestId)
    clearTimeout(pending.timer)
    pending.resolve({ decision: accept ? 'accept' : 'decline' })
    await this.options.onEvent({ type: 'activity', text: `Approval ${requestId} ${accept ? 'accepted' : 'declined'}.` }, source)
  }

  private persistActiveTurn(binding: ChannelBinding, activeTurnId: string | undefined): void {
    const updatedAt = (this.options.now ?? (() => new Date()))().toISOString()
    this.binding = { ...binding, activeTurnId, updatedAt }
    this.options.bindings.put(this.binding)
  }

  private observeResume(thread: any): void {
    if (thread?.status?.type !== 'active') return this.markThreadIdle()
    this.threadRevision++
    this.threadBusy = true
    this.busyTurnId = thread.turns?.findLast((t: any) => t.status === 'inProgress')?.id
  }

  private reconcileCompletion(thread: any, turnId: string, revision: number): void {
    // A TUI turn may have started while thread/read was in flight. A completed
    // Channel turn alone never authorizes releasing that newer turn.
    if (thread.id !== this.binding?.runtimeSessionId) return
    // The turn/start result can beat its own queued notification. A completed
    // read still proves that exact ID finished if its start was the only
    // intervening transition. Never relax the fence for a generic active event.
    const ownStart = this.threadRevision === revision + 1 &&
      this.lastStartRevision === this.threadRevision && this.busyTurnId === turnId
    if (revision !== this.threadRevision && !ownStart) return
    if (this.busyTurnId && this.busyTurnId !== turnId) return
    const active = thread.turns?.findLast((t: any) => t.status === 'inProgress')
    if (active || thread.status?.type === 'active') {
      this.threadBusy = true
      this.busyTurnId = active?.id
      return
    }
    this.markThreadIdle()
  }

  private readonly observeThreadState = (message: any): void => {
    if (!this.binding || message.params?.threadId !== this.binding.runtimeSessionId) return
    const id = message.params.turn?.id ?? message.params.turnId
    if (message.method === 'turn/started' ||
        (message.method === 'thread/status/changed' && message.params.status?.type === 'active')) {
      this.threadRevision++
      this.threadBusy = true
      if (message.method === 'turn/started') {
        this.lastStartRevision = this.threadRevision
        this.busyTurnId = id
      }
    }
    if ((message.method === 'turn/completed' && (!this.busyTurnId || id === this.busyTurnId)) ||
        (message.method === 'thread/status/changed' && message.params.status?.type === 'idle')) {
      this.markThreadIdle()
    }
  }

  private markThreadIdle(): void {
    this.threadRevision++
    this.busyTurnId = undefined
    this.threadBusy = false
    for (const resolve of this.idleWaiters) resolve()
    this.idleWaiters.clear()
  }

  private async waitUntilThreadIdle(signal: AbortSignal): Promise<void> {
    if (!this.threadBusy || signal.aborted) return
    await new Promise<void>((resolve, reject) => {
      // A TUI turn has no Channel completion watcher. While a delivery is
      // actually waiting, check lightweight status without loading the rollout.
      let checking = false
      const probe = setInterval(async () => {
        if (checking || !this.binding || !this.threadBusy) return
        checking = true
        const revision = this.threadRevision
        const threadId = this.binding.runtimeSessionId
        try {
          const { thread } = await this.options.client.request('thread/read', { threadId, includeTurns: false }, 5000)
          if (this.idleWaiters.has(done) && revision === this.threadRevision &&
              thread?.id === threadId && thread.status?.type === 'idle') this.markThreadIdle()
        } catch { /* No proof of idle: keep waiting for a notification. */ }
        finally { checking = false }
      }, this.options.completionPollIntervalMs ?? 10_000)
      probe.unref()
      const done = () => { clearInterval(probe); clearTimeout(timer); this.idleWaiters.delete(done); signal.removeEventListener('abort',done); resolve() }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort',done)
        clearInterval(probe)
        this.idleWaiters.delete(done)
        reject(new Error('Codex thread remained busy for 10 minutes'))
      }, 10 * 60_000)
      timer.unref()
      this.idleWaiters.add(done)
      signal.addEventListener('abort',done,{once:true})
    })
  }
}

function finalAgentText(turn: any): string {
  const messages = Array.isArray(turn?.items)
    ? turn.items.filter((item: any) => item?.type === 'agentMessage' && typeof item.text === 'string' && item.text)
    : []
  return messages.at(-1)?.text ?? ''
}
