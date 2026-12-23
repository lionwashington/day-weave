// One bounded, editable preview per linked-device turn. Use a fresh final
// only if an edit is not possible, never after an ambiguous final attempt.
export class WhatsAppProgress {
  private last = 0
  private busy?: Promise<void>
  private renewAfter = 720_000
  private failed = false
  private created = Date.now()
  private closed = false
  private timer?: NodeJS.Timeout
  private text: string
  private edit: (text: string) => Promise<boolean>
  private renew?: (text: string) => Promise<boolean>
  constructor(initial: string, edit: (text: string) => Promise<boolean>, signal?: AbortSignal,
              renew?: (text: string) => Promise<boolean>) {
    this.renew = renew
    this.text = initial
    this.edit = edit
    if (!signal || signal.aborted) return
    signal.addEventListener('abort', () => this.stop(), {once: true})
    const start = Date.now()
    this.timer = setInterval(() => {
      const seconds = Math.floor((Date.now() - start) / 1000)
      void this.update(this.text, seconds)
    }, 30_000)
    this.timer.unref()
  }
  stop() {
    this.closed = true
    clearInterval(this.timer)
  }
  async finish(text: string, fallback: () => Promise<string|null>) {
    this.stop()
    await this.busy
    if (this.failed || Date.now() - this.created >= 720_000 || text.length > 4000) return fallback()
    try { if (await this.edit(text)) return null } catch { return 'WhatsApp: final edit not confirmed' }
    // No request was sent or the server refused the edit. Never retry an
    // edit whose outcome is ambiguous.
    return fallback()
  }
  async update(text: string, seconds?: number) {
    this.text = text
    if (this.closed || this.busy || Date.now() - this.last < 2500) return null
    const age = Date.now() - this.created
    const expired = age >= 720_000
    if (expired && (seconds === undefined || age < this.renewAfter)) return null
    if (expired && !this.renew) { this.stop(); return null }
    this.last = Date.now()
    this.busy = (async () => {
      const preview = Array.from(text).slice(0, 1200).join('') + (seconds ? ' · ' + seconds + 's' : ' …')
      if (!await (expired ? this.renew!(preview) : this.edit(preview))) {
        this.failed = true; this.stop()
      } else if (expired) {
        this.created = Date.now()
        this.renewAfter = Math.min(3600_000, this.renewAfter * 2)
      }
    })().catch(() => {this.failed=true; this.stop()})
    await this.busy
    this.busy = undefined
    return null
  }
}
