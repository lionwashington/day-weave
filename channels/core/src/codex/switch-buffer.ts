import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import type { RuntimeTarget, RuntimeTargetMessage } from '../targets.ts'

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
  state: { held: boolean; expectedRuntime?: string; upgrade?: UpgradeHold; entries: Array<{ message: RuntimeTargetMessage; status: string }> }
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
  save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    writeFileSync(this.file + '.tmp', JSON.stringify(this.state), { mode: 0o600 })
    renameSync(this.file + '.tmp', this.file)
  }
  async deliver(message: RuntimeTargetMessage): Promise<void> {
    // Do not queue a Codex decision behind the turn waiting for it. Pass it
    // through the normal target, which still validates the sender and request.
    if (this.control && (message.content.trim() === '/stop' || /^\/(?:approve|deny)\s+\d+$/i.test(message.content.trim()))) {
      return this.control(message)
    }
    this.state.entries.push({ message, status: 'pending' })
    this.save()
  }
  async drain(target: RuntimeTarget, canRelease:()=>boolean=()=>true, handoff:()=>void=()=>{}): Promise<void> {
    if (this.draining) throw new Error('queue already draining')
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
      entry.status = 'in-flight'; this.save()
      try { await target.deliver(entry.message); entry.status = 'delivered' }
      catch { entry.status = 'uncertain' }
      // A stopped worker must not overwrite a successor's durable queue.
      if (!canRelease()) {
        entry.status = 'uncertain'
        throw Error('runtime ownership changed during delivery')
      }
      this.save()
    }
    if(!canRelease())throw Error('runtime ownership changed during release')
    this.state.held = false
    delete this.state.upgrade
    this.save();handoff()
    }finally{this.control=undefined;this.draining=false}
  }
}
