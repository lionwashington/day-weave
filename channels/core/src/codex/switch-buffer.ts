import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { hasInboxView, projected, restoreProjection } from '../copyparty.ts'
import type { RuntimeTarget, RuntimeTargetMessage } from '../targets.ts'
import { parseTurnCommand, type TurnCommand } from '../turn-queue.ts'

export interface UpgradeHold {
  id: string
  runtime: string
  threadId: string
  cwd: string
  released: boolean
}

/** Durable hold during an explicit session switch. Never replay an ambiguous
 * in-flight delivery after a crash. No message text is written to diagnostics. */
export class SwitchBuffer implements RuntimeTarget {
  readonly runtime = 'codex'
  readonly name: string
  readonly file: string
  draining = false
  private control?: (message: RuntimeTargetMessage) => Promise<void>
  private activeDrain?: RuntimeTarget['controlTurn']
  state: { held: boolean; expectedRuntime?: string; upgrade?: UpgradeHold; entries: Array<{ message: RuntimeTargetMessage; status: string; inboxMate?: string }> }
  constructor(name: string, file: string, begin?: { upgrade?: UpgradeHold; expectedRuntime?: string }) {
    this.name = name; this.file = file
    this.state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { held: true, entries: [] }
    // A previous owner may have submitted these before dying. Never replay.
    for(const entry of this.state.entries)if(entry.status==='in-flight')entry.status='uncertain'
    if (begin) {
      this.state.held = true
      this.state.upgrade = begin.upgrade
      if (begin.expectedRuntime) this.state.expectedRuntime = begin.expectedRuntime
    }
    this.save()
  }
  isAlive(): boolean { return true }
  controlTurn(command:TurnCommand,source:RuntimeTargetMessage,platform:string) {
    // Never journal a cancel for a future generation, or apply an ordinary
    // /clear to a durable handoff. Only the in-flight delivery is stoppable.
    if (command.kind==='stop' && this.activeDrain) return this.activeDrain(command,source,platform)
    return '正在切换会话或恢复投递；命令未执行、未排队，请稍后重试。'
  }
  save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = this.file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600, flag: 'wx' })
      renameSync(tmp, this.file)
    } catch (err:any) {
      if (err?.code !== 'EEXIST') try { unlinkSync(tmp) } catch {}
      throw err
    }
  }
  async deliver(message: RuntimeTargetMessage): Promise<void> {
    // Do not queue a Codex decision behind the turn waiting for it. Pass it
    // through the normal target, which still validates the sender and request.
    if (this.control && /^\/(?:approve|deny)\s+\d+$/i.test(message.content.trim())) {
      return this.control(message)
    }
    const files = message.attachments ?? []
    const inboxMate = projected(files) ? this.name : undefined
    if (hasInboxView(files) && !inboxMate) throw Error('unverified inbox originals')
    this.state.entries.push({ message, status: 'pending', inboxMate })
    try { this.save() } catch (err) { this.state.entries.pop(); throw err }
  }
  async drain(target: RuntimeTarget, canRelease:()=>boolean=()=>true, handoff:()=>void=()=>{},
              unavailable?:(chat:string)=>Promise<void>): Promise<void> {
    if (this.draining) throw new Error('queue already draining')
    if (target.name !== this.name) throw Error('queue owner mismatch')
    this.draining = true
    if (this.state.upgrade?.released && target.runtime === 'codex') {
      this.control = async message => {
        if (!canRelease()) throw Error('runtime ownership changed during delivery')
        await target.deliver(message)
      }
    }
    try{for (const entry of this.state.entries) {
      if (entry.status !== 'pending') continue
      if(!canRelease())throw Error('runtime ownership changed while draining')
      const {attachments:files=[],meta}=entry.message
      // Older releases could persist a bare /stop. It has no turn identity
      // after a handoff; never apply it or turn it into a new model prompt.
      if (!meta.source && !meta.literal_text && !files.length && !meta.attachment_path &&
          parseTurnCommand(entry.message.content)) {
        entry.status='expired-control'
        try { this.save() } catch(err) { entry.status='pending'; throw err }
        continue
      }
      if (entry.inboxMate !== undefined || hasInboxView(files)) {
        // Older journals predate inboxMate. Only accept the actual original
        // array and matching indexed paths written by owner ingress.
        const bound=meta.channel_name===this.name && !!meta.chat_id &&
          (entry.inboxMate===this.name || (entry.inboxMate===undefined &&
            meta.attachment_count===String(files.length) && meta.attachment_path===files[0]?.path &&
            files.every((f,i)=>meta['attachment_'+(i+1)+'_path']===f.path)))
        // A lease can be replaced or a file can expire even without a
        // daemon restart. Revalidate every held batch at release.
        const valid=bound && await restoreProjection(this.name,files).catch(()=>false)
        if(!canRelease())throw Error('runtime ownership changed during inbox validation')
        if(!valid){
          entry.status='unavailable'
          try { this.save() } catch(err) { entry.status='pending'; throw err }
          if(bound && unavailable)await unavailable(meta.chat_id)
          continue
        }
      }
      entry.status = 'in-flight'
      try { this.save() } catch(err) { entry.status='pending'; throw err }
      if(target.controlTurn) this.activeDrain=(command,source,platform)=>canRelease()
        ? target.controlTurn!(command,source,platform) : '会话已更换，命令未执行。'
      try { await target.deliver(entry.message); entry.status = 'delivered' }
      catch { entry.status = 'uncertain' }
      finally { this.activeDrain=undefined }
      // A stopped worker must not overwrite a successor's durable queue.
      if (!canRelease()) {
        entry.status = 'uncertain'
        throw Error('runtime ownership changed during delivery')
      }
      this.save()
    }
    if(!canRelease())throw Error('runtime ownership changed during release')
    const {held,upgrade}=this.state
    this.state.held = false
    delete this.state.upgrade
    try { this.save() } catch(err) { Object.assign(this.state,{held,upgrade}); throw err }
    handoff()
    }finally{this.control=undefined;this.draining=false}
  }
}
