// One Telegram getUpdates consumer, independent of grammY's outbound connection
// pool. Inspect HTTP metadata BEFORE decoding JSON: proxies may return HTML.
import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { setTimeout as sleep } from 'node:timers/promises'
import fetch from 'node-fetch'
import type { Update } from 'grammy/types'

type Kind = 'rate_limit' | 'auth' | 'conflict' | 'upstream' | 'http' | 'timeout'
  | 'dns' | 'network' | 'invalid_response' | 'handle_update'
type Failure = {
  kind: Kind
  http_status: number | null
  api_code: number | null
  retry_after_ms: number
}

function retryMs(value: unknown): number {
  const ms = typeof value === 'number' ? value * 1000 : 0
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0
}

function headerMs(header: string | null): number {
  if (!header) return 0
  if (/^\d+$/.test(header)) return retryMs(Number(header))
  if (!header.endsWith(' GMT')) return 0
  return Math.max(0, Date.parse(header) - Date.now()) || 0
}

// No message, description, URL, headers or arbitrary error codes escape here.
export function classifyPollFailure(
  status: number | null, body: any, retryHeader: string | null, transport?: 'timeout' | 'dns' | 'network',
): Failure {
  const code = body?.error_code
  const api = Number.isInteger(code) && code >= 400 && code < 600 ? code : null
  const codes = [status, api]
  const kind: Kind = codes.includes(429) ? 'rate_limit'
    : codes.includes(401) || codes.includes(403) ? 'auth'
    : codes.includes(409) ? 'conflict'
    : codes.some(n => n !== null && n >= 500) ? 'upstream'
    : codes.some(n => n !== null && n >= 400) ? 'http'
    : transport ?? 'invalid_response'
  const retry = Math.max(headerMs(retryHeader), retryMs(body?.parameters?.retry_after))
  return { kind, http_status: status, api_code: api, retry_after_ms: retry }
}

export function pollBudget(seconds: number, hardMs: number, probing: boolean) {
  // Zero retains the original 500s library fallback for normal polling.
  const normal = hardMs === 0 ? 500_000
    : Number.isFinite(hardMs) && hardMs > 0 ? Math.min(2_147_483_647, Math.ceil(hardMs)) : 35_000
  return {
    timeout: probing ? Math.min(3, seconds) : seconds,
    deadline: probing ? Math.min(8000, normal) : normal,
  }
}

type Result = { updates: Update[] } | { failure: Failure }

async function requestUpdates(url: string, agent: HttpAgent, offset: number,
                              timeout: number, deadline: number): Promise<Result> {
  const signal = AbortSignal.timeout(deadline)
  let status: number | null = null
  let retry: string | null = null
  try {
    const response = await fetch(url, {
      method: 'POST', agent, signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offset, timeout, allowed_updates: ['message', 'callback_query'] }),
    })
    status = response.status
    retry = response.headers.get('retry-after')
    const data = await response.json()
    if (response.ok && data?.ok === true && Array.isArray(data.result)
      && data.result.every((u: Update) => Number.isSafeInteger(u?.update_id) && u.update_id >= 0)) {
      return { updates: data.result }
    }
    return { failure: classifyPollFailure(status, data, retry) }
  } catch (err: any) {
    const transport = signal.aborted || err?.code === 'ETIMEDOUT' ? 'timeout'
      : err?.type === 'invalid-json' ? undefined
      : ['EAI_AGAIN', 'ENOTFOUND'].includes(err?.code) ? 'dns' : 'network'
    return { failure: classifyPollFailure(status, null, retry, transport) }
  }
}

type Options = { poll_timeout: number; poll_hard_timeout_ms: number }
type Fault = Failure & { at: string; phase: 'anchor' | 'getUpdates' | 'handleUpdate'; elapsed_ms: number; delay_ms: number }
const elapsed = (since: number) => Math.max(0, Math.round(performance.now() - since))

export class TelegramPoller {
  #url: string
  #agent: HttpAgent
  #options: Options
  #log: (line: string) => void
  #failedSince: number | null = null
  #errors = 0
  #streak = 0
  #lastError: Fault | null = null
  #recoveries = 0
  #lastOutageMs: number | null = null
  #resets = 0
  #lastLag: number | null = null
  #maxLag: number | null = null
  #lastUpdate = -1
  #retryAt = 0
  #closed = false

  constructor(root: string, token: string, options: Options, log: (line: string) => void) {
    this.#url = root + '/bot' + token + '/getUpdates'
    this.#options = options
    this.#log = log
    this.#agent = this.#pool()
  }

  #pool() {
    const Agent = this.#url.startsWith('https:') ? HttpsAgent : HttpAgent
    return new Agent({ keepAlive: true, maxSockets: 1 })
  }

  close() {
    this.#closed = true
    this.#agent.destroy()
  }

  get degraded() { return this.#failedSince !== null }
  get probing() { return this.#streak > 0 || (this.degraded && this.#lastError?.kind === 'rate_limit') }

  async receive(offset: number, anchor = false): Promise<Update[] | null> {
    const { poll_timeout, poll_hard_timeout_ms } = this.#options
    const {timeout, deadline} = pollBudget(anchor ? 0 : poll_timeout, poll_hard_timeout_ms, this.probing)
    const start = performance.now()
    const result = await requestUpdates(this.#url, this.#agent, offset, timeout, deadline)
    if (this.#closed) return null
    if ('failure' in result) {
      await this.#fail(result.failure, anchor ? 'anchor' : 'getUpdates', elapsed(start))
      return null
    }
    this.#streak = 0
    return result.updates
  }

  handleError(start: number) {
    return this.#fail({ kind: 'handle_update', http_status: null, api_code: null, retry_after_ms: 0 },
      'handleUpdate', elapsed(start))
  }

  async #fail(fault: Failure, phase: Fault['phase'], elapsed_ms: number) {
    this.#failedSince ??= performance.now()
    this.#errors++
    const transient = ['timeout', 'network', 'dns', 'invalid_response', 'upstream'].includes(fault.kind)
    this.#streak = transient ? this.#streak + 1 : 0
    const reset = this.#streak > 0 && this.#streak % 2 === 0
    if (reset) {
      this.#agent.destroy()
      this.#agent = this.#pool()
      this.#resets++
    }
    const backoff = transient ? Math.min(this.#streak, 3) * 1000 : 3000
    const delay_ms = Math.max(fault.retry_after_ms, backoff)
    this.#lastError = { ...fault, phase, elapsed_ms, delay_ms, at: new Date().toISOString() }
    this.#log(phase + ' failed ' + JSON.stringify({ ...this.#lastError, reset }))
    // Never let a delay beyond Node's setTimeout limit wrap to a 1ms retry.
    this.#retryAt = performance.now() + delay_ms
    while (!this.#closed && performance.now() < this.#retryAt) {
      await sleep(Math.min(60_000, Math.ceil(this.#retryAt - performance.now())), undefined, { ref: false })
    }
  }

  recovered() {
    if (this.#failedSince === null) return
    this.#lastOutageMs = elapsed(this.#failedSince)
    this.#failedSince = null
    this.#recoveries++
    this.#log('Telegram inbound recovered duration_ms=' + this.#lastOutageMs)
  }

  // Called at receipt, not dispatch: a slow download or deferred replay must
  // not inflate the measured Telegram → Channel delay.
  observe(updates: Update[], ownerId: number, now: number) {
    for (const { update_id, message } of updates) {
      if (!message || message.from?.id !== ownerId || update_id <= this.#lastUpdate) continue
      this.#lastUpdate = update_id
      if (!Number.isSafeInteger(message.date) || message.date <= 0) continue
      this.#lastLag = Math.max(0, now - message.date * 1000)
      this.#maxLag = Math.max(this.#maxLag ?? 0, this.#lastLag)
    }
  }

  status() {
    return {
      poll_errors_total: this.#errors,
      last_poll_error: this.#lastError,
      poll_recoveries_total: this.#recoveries,
      poll_pool_resets_total: this.#resets,
      poll_probe: this.probing,
      poll_retry_in_ms: Math.max(0, Math.ceil(this.#retryAt - performance.now())),
      poll_outage_ms: this.#failedSince === null ? 0 : elapsed(this.#failedSince),
      last_poll_outage_ms: this.#lastOutageMs,
      last_message_lag_ms: this.#lastLag,
      max_message_lag_ms: this.#maxLag,
    }
  }
}
