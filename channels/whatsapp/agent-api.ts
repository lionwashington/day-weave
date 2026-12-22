// WhatsApp Agent Platform v1 (NOT the Business Cloud API). Only the agent's
// creator is addressable. No configurable endpoints or forwarded redirects.
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const api = 'https://api.whatsapp.com/agent/v1'
export const mediaLimits = {image: 5 * 1024 ** 2, sticker: 500 * 1024,
  audio: 16 * 1024 ** 2, video: 16 * 1024 ** 2, document: 16 * 1024 ** 2}

export class ApiError extends Error {
  status: number
  code: number
  constructor(status = 0, code = 0) {
    super('WhatsApp request failed')
    this.status = status
    this.code = code
  }
}

async function bytes(response: Response, max: number) {
  if (!response.body || Number(response.headers.get('content-length')) > max) {
    await response.body?.cancel()
    throw new ApiError()
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > max) throw new ApiError()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export function decode(raw: string) {
  // Never round a signed 64-bit cursor through a JS Number.
  return JSON.parse(raw, ((key: string, value: unknown, ctx?: {source?: string}) => {
    if (key !== 'next_offset' || typeof value !== 'number') return value
    return ctx?.source ?? (Number.isSafeInteger(value) ? String(value) : null)
  }) as any)
}

export class AgentApi {
  #token: string
  #request: typeof fetch
  #times = new Map<string, number[]>()
  #out = Promise.resolve()

  constructor(token: string, request = fetch) {
    this.#token = token
    this.#request = request
  }

  // Independent rolling budgets. Optional typing never blocks inbound polling.
  private async slot(name: string, optional = false) {
    const limit = name === 'updates' ? 15 : 12
    const times = this.#times.get(name) ?? []
    this.#times.set(name, times)
    for (;;) {
      const now = Date.now()
      while (times.length && times[0] <= now - 60_000) times.shift()
      if (times.length < limit) { times.push(now); return true }
      if (optional) return false
      await delay(times[0] + 60_001 - now)
    }
  }

  private async call(path: string, payload?: object) {
    const response = await this.#request(api + path, {
      headers: {Authorization: 'Bearer ' + this.#token, 'Content-Type': 'application/json'},
      method: payload ? 'POST' : 'GET', redirect: 'error',
      body: payload ? JSON.stringify({messaging_product:'whatsapp', ...payload}) : undefined,
      signal: AbortSignal.timeout(path.startsWith('/updates?') ? 26_000 : 12_000),
    })
    if (response.status === 204 && path.startsWith('/updates?')) return null
    const data = decode((await bytes(response, 4 * 1024 ** 2)).toString())
    if (!response.ok || !data || data.error) throw new ApiError(response.status,
      Number.isInteger(data?.error?.code) ? data.error.code : 0)
    return data
  }

  async updates(offset: string) {
    await this.slot('updates')
    return this.call('/updates?limit=50&timeout=15&offset=' + encodeURIComponent(offset))
  }

  async read(id: string, optional = false) {
    if (!await this.slot('statuses', optional)) return
    const ack = await this.call('/statuses', {
      status: 'read', message_id: id, typing_indicator: {type: 'text'},
    })
    if (ack.success !== true) throw new ApiError()
  }

  send(to: string, text: string): Promise<string | null> {
    const task = this.#out.then(async () => {
      if (!/^user:\d+$/.test(to) || !text.trim()) return 'WhatsApp: invalid recipient or body'
      const chars = Array.from(text)
      let sent = 0
      for (let i = 0; i < chars.length; i += 4096) {
        const body = chars.slice(i, i + 4096).join('')
        for (let attempt = 0; ; ++attempt) {
          try {
            await this.slot('messages')
            const ack = await this.call('/messages', {to, type: 'text', text: {body}})
            if (!/^wamid\..+/.test(ack.messages?.[0]?.id) ||
                (ack.contacts && ack.contacts[0]?.wa_id !== to)) throw new ApiError()
            sent++
            break
          } catch (e) {
            // Retry explicit rejections only. A timeout / 500 can mean accepted.
            if (e instanceof ApiError && attempt < 2 &&
                (e.status === 429 || (e.status === 503 && e.code === 131016))) {
              await delay(2000 * 2 ** attempt)
              continue
            }
            return 'WhatsApp: send not confirmed; accepted chunks=' + sent
          }
        }
      }
      return null
    })
    this.#out = task.then(() => {}, () => {})
    return task
  }

  async media(type: keyof typeof mediaLimits, media: {id: string, sha256: string}) {
    if (!Object.hasOwn(mediaLimits, type) || typeof media?.id !== 'string' ||
        !/^[\w-]{1,128}$/.test(media.id)) throw new ApiError()
    await this.slot('media')
    const meta = await this.call('/media/' + media.id)
    const url = 'https://lookaside.fbsbx.com/agent/v1/media/' + media.id + '/content'
    if (meta.id !== media.id || meta.url !== url || meta.messaging_product !== 'whatsapp' ||
        !Number.isSafeInteger(meta.file_size) || meta.file_size <= 0 ||
        meta.file_size > mediaLimits[type]) throw new ApiError()
    const response = await this.#request(url, {headers: {Authorization: 'Bearer ' + this.#token},
      signal: AbortSignal.timeout(30_000), redirect: 'error'})
    if (!response.ok) { await response.body?.cancel(); throw new ApiError() }
    const data = await bytes(response, meta.file_size)
    const sum = createHash('sha256').update(data).digest()
    if (data.length !== meta.file_size || meta.sha256 !== sum.toString('hex') ||
        media.sha256 !== sum.toString('base64')) throw new ApiError()
    return data
  }
}
