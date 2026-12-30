import type { RuntimeTargetMessage } from './targets.ts'
import type { CodexChannelEvent } from './codex/channel-target.ts'
import { ownerTurn } from './outbound.ts'
import { transfers } from './transfer.ts'

export type TurnCommand =
  | { kind: 'stop' | 'stopall' | 'invalid' }
  | { kind: 'clear' | 'queue'; id?: number }
  | { kind: 'interrupt'; text: string }

export function parseTurnCommand(text: string): TurnCommand | undefined {
  const match = /^\/(stopall|stop|queue|clear|interrupt)(?:\s+([\s\S]*))?$/i.exec(text.trim())
  if (!match) return
  const kind = match[1].toLowerCase() as TurnCommand['kind']
  if (kind === 'interrupt') return { kind, text: match[2]?.trim() ?? '' }
  if (!match[2]) return { kind }
  if ((kind === 'queue' || kind === 'clear') && /^[1-9]\d*$/.test(match[2])) {
    const id = Number(match[2])
    if (Number.isSafeInteger(id)) return { kind, id }
  }
  return { kind: 'invalid' }
}

type Emit = (event: CodexChannelEvent, source: RuntimeTargetMessage) => void | Promise<void>
type Entry = {
  source: RuntimeTargetMessage
  id?: number
  received: number
  owner: boolean
  resolve: () => void
  reject: (err: unknown) => void
}

const characters = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
function preview(text: string) {
  let count = 0
  for (const {index} of characters.segment(text)) {
    if (++count > 100) return text.slice(0,index).replace(/\s/g,' ') + '......'
  }
  return text.replace(/\s/g,' ')
}

function describe({source}: Entry, full = false) {
  const files = source.attachments?.length || (source.meta.attachment_path ? 1 : 0)
  // Use only the submitted body. No native IDs, file paths or generated file names.
  const body = source.meta.attachment_placeholder === 'true'
    ? (files ? '' : '附件下载失败') : source.content
  const text = full ? body : preview(body)
  if (full) return (files ? ' · '+files+' 个附件' : '') + (text ? '\n'+text : '')
  return [text, files ? files+' 个附件' : ''].filter(Boolean).join(' · ')
}

// One cancellation latch per submission, never a mutable "cancel whichever
// turn is current" callback. The native turn ID can arrive after /stop.
export class TurnControl {
  private controller = new AbortController()
  readonly signal = this.controller.signal
  finished = false
  stop() { if (!this.finished) this.controller.abort() }
  onStop(cancel: () => void) {
    if (this.signal.aborted) cancel()
    else this.signal.addEventListener('abort', cancel, { once: true })
  }
}

// The only FIFO for one Channel runtime target. Each entry retains its own
// completion promise (transfer reservations, cron and handoff depend on it).
export class TurnQueue {
  private waiting: Entry[] = []
  private active?: { entry: Entry; control: TurnControl; started: number }
  private readonly run: (source: RuntimeTargetMessage, control: TurnControl) => Promise<void>
  private readonly emit: Emit
  constructor(run: TurnQueue['run'], emit: Emit) {
    this.run = run
    this.emit = emit
  }
  get busy() { return !!this.active || this.waiting.length > 0 }

  // Only current waiters reserve numbers. A priority correction may put
  // the largest number at the front, so neither length nor tail is enough.
  private nextWaitingId(chat: string) {
    let max = 0
    for (const entry of this.waiting) {
      if (entry.owner && entry.source.meta.chat_id === chat && entry.id !== undefined) {
        max = Math.max(max, entry.id)
      }
    }
    return max + 1
  }

  add(source: RuntimeTargetMessage, platform: string, externalBusy = false, first = false): Promise<void> {
    const owner = ownerTurn(platform, source)
    if (owner) void this.emit({type:'pending', queued:this.busy || externalBusy}, source)
    return new Promise((resolve, reject) => {
      const entry: Entry = { source, owner, resolve, reject, received: performance.now() }
      if (owner && this.busy) entry.id = this.nextWaitingId(source.meta.chat_id)
      if (first) this.waiting.unshift(entry)
      else this.waiting.push(entry)
      this.next()
    })
  }

  private next() {
    if (this.active) return
    const entry = this.waiting.shift()
    if (!entry) return
    const control = new TurnControl()
    this.active = { entry, control, started: performance.now() }
    const release = () => { this.active = undefined; this.next() }
    this.run(entry.source, control).then(
      () => { release(); entry.resolve() },
      error => { release(); entry.reject(error) },
    )
  }

  // Only reached via authenticated, single-target platform ingress. A command
  // is a snapshot: never let slow network I/O retarget a later message.
  control(command: TurnCommand, source: RuntimeTargetMessage, platform: string): string {
    if (!ownerTurn(platform,source)) return '未获授权。'
    const mine = (e: Entry) => e.owner && e.source.meta.chat_id === source.meta.chat_id
    const active = this.active
    const {kind} = command
    if (kind === 'invalid') return '参数错误，未执行。请用 /queue 序号 查看或 /clear 序号 移除等待消息；/stop 只停止当前任务。'
    const id = kind === 'queue' || kind === 'clear' ? command.id : undefined
    const selected = (e: Entry) => mine(e) && (id === undefined || id === e.id)
    const waiting = this.waiting.filter(selected)
    if (id !== undefined && !waiting.length) return '找不到序号为 '+id+' 的等待消息。'
    if (kind === 'queue') {
      const now = performance.now()
      const seconds = (since:number) => Math.floor((now-since)/1000)+' 秒'
      if (id !== undefined) {
        const entry = waiting[0]
        return '等待消息 '+id+' · 等待 '+seconds(entry.received)+describe(entry,true)
      }
      const state = !active ? '空闲' : !mine(active.entry) ? '正在处理其他任务'
        : active.control.finished ? '正在收尾' : active.control.signal.aborted ? '正在停止' : '正在处理'
      const current = active && mine(active.entry)
        ? state+'：'+describe(active.entry)+' · 已用 '+seconds(active.started) : state
      const rows = waiting.map(e => e.id+'. '+describe(e)+' · 等待 '+seconds(e.received))
      return [current+'；本聊天等待 '+waiting.length+' 条。',...rows].join('\n')
    }
    if (kind === 'interrupt' && !command.text) return '请使用 /interrupt 新指令；只停止请用 /stop。'
    let removed = ''
    if (kind === 'clear' || kind === 'stopall') {
      this.waiting = this.waiting.filter(e => !selected(e))
      for (const entry of waiting) {
        // A preview adapter can fail synchronously too. Settle each removed
        // delivery independently so no transfer reservation stays held.
        Promise.resolve().then(()=>this.emit({type:'withdrawn'}, entry.source)).then(entry.resolve,entry.reject)
      }
      removed = id === undefined ? '已移除 ' + waiting.length + ' 条等待消息。' : '已移除序号为 '+id+' 的等待消息。'
      if (kind === 'clear') return removed
    }
    if (active && !mine(active.entry)) return removed + '当前任务不属于本聊天，未中断或插队。'
    if (active?.control.signal.aborted) return removed + '已请求停止，请等待结果；未重复提交。'
    const stop = active && !active.control.finished
    if (stop) active.control.stop()
    if (kind === 'interrupt') {
      // A literal replacement is data, not another slash command. Do not
      // await the new turn on the inbound poller.
      void transfers.track(() => this.add({...source,content:command.text},platform,false,true)).catch(()=>{})
      return (stop ? '已请求停止当前任务，' : '') + '新指令已优先安排。'
    }
    return removed + (stop ? 'Interrupt requested. 已请求停止当前任务。' : '没有可中断的当前任务。')
  }
}
