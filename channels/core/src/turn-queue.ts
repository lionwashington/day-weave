import type { RuntimeTargetMessage } from './targets.ts'
import type { CodexChannelEvent } from './codex/channel-target.ts'
import { ownerTurn } from './outbound.ts'
import { transfers } from './transfer.ts'

export type TurnCommand =
  | { kind: 'stop' | 'stopall' | 'clear' | 'queue' }
  | { kind: 'interrupt'; text: string }

export function parseTurnCommand(text: string): TurnCommand | undefined {
  const match = /^\/(stopall|stop|queue|clear|interrupt)(?:\s+([\s\S]*))?$/i.exec(text.trim())
  if (!match) return
  const kind = match[1].toLowerCase() as TurnCommand['kind']
  if (kind === 'interrupt') return { kind, text: match[2]?.trim() ?? '' }
  if (!match[2]) return { kind }
}

type Emit = (event: CodexChannelEvent, source: RuntimeTargetMessage) => void | Promise<void>
type Entry = {
  source: RuntimeTargetMessage
  received: number
  owner: boolean
  resolve: () => void
  reject: (err: unknown) => void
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
  private active?: { entry: Entry; control: TurnControl }
  private readonly run: (source: RuntimeTargetMessage, control: TurnControl) => Promise<void>
  private readonly emit: Emit
  constructor(run: TurnQueue['run'], emit: Emit) {
    this.run = run
    this.emit = emit
  }
  get busy() { return !!this.active || this.waiting.length > 0 }

  add(source: RuntimeTargetMessage, platform: string, externalBusy = false, first = false): Promise<void> {
    const owner = ownerTurn(platform, source)
    if (owner) void this.emit({type:'pending', queued:this.busy || externalBusy}, source)
    return new Promise((resolve, reject) => {
      const entry = { source, owner, resolve, reject, received: performance.now() }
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
    this.active = { entry, control }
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
    const waiting = this.waiting.filter(mine)
    const {kind} = command
    if (kind === 'queue') {
      const state = !active ? '空闲' : !mine(active.entry) ? '正在处理其他任务'
        : active.control.finished ? '正在收尾' : active.control.signal.aborted ? '正在停止' : '正在处理'
      // A queue status may appear in a shared chat. No text, paths, file
      // names or native IDs in the listing.
      const rows = waiting.slice(0,10).map(({source,received},i) => {
        const files = source.attachments?.length || (source.meta.attachment_path ? 1 : 0)
        const age = Math.floor((performance.now()-received)/1000)
        return (i+1) + '. ' + (files ? files+' 个附件' : '文字') + ' · 等待 '+age+' 秒'
      })
      if (waiting.length > rows.length) rows.push('其余 '+(waiting.length-rows.length)+' 条未展开。')
      return [state + '；本聊天等待 ' + waiting.length + ' 条。',...rows].join('\n')
    }
    if (kind === 'interrupt' && !command.text) return '请使用 /interrupt 新指令；只停止请用 /stop。'
    let removed = ''
    if (kind === 'clear' || kind === 'stopall') {
      this.waiting = this.waiting.filter(e => !mine(e))
      for (const entry of waiting) {
        Promise.resolve(this.emit({type:'withdrawn'}, entry.source)).then(entry.resolve,entry.reject)
      }
      removed = '已移除 ' + waiting.length + ' 条等待消息。'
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
