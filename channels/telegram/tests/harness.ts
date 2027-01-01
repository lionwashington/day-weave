// e2e harness: a mock Telegram Bot API server + helpers to spawn the daemon in
// an isolated data dir pointed at the mock (TELEGRAM_API_ROOT), and to connect a
// real MCP client. Lets us characterize the FULL message flow (inbound getUpdates
// → dispatch → MCP notification; reply → sendMessage; cc2cc; 404; status) without
// touching real Telegram or the production daemon.
import express from 'express'
import { createServer, type Server as HttpServer } from 'http'
import { spawn, type ChildProcess } from 'child_process'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'fs'
import { join, dirname } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'
import type { AddressInfo } from 'net'

const PKG_DIR = dirname(fileURLToPath(import.meta.url)).replace(/\/tests$/, '')

export type TgUpdate = Record<string, any>

export interface MockTelegram {
  textReceipts: {send:unknown[]; edit:unknown[]}
  documents: Buffer[]
  documentResponses: number[]
  failNextSends(n: number, accepted?: boolean): void
  sendAttempts(): number
  url: string
  port: number
  /** Queue an update to be returned by the next getUpdates poll. */
  push(u: TgUpdate): void
  /** All sendMessage calls the daemon made: {chat_id, text}. */
  sent(): Array<{ chat_id: string; text: string; reply_markup?:any }>
  /** All sendChatAction calls (typing ACKs). */
  chatActions(): Array<{ chat_id: string; action: string }>
  /** Make getUpdates hang forever (never respond) — mimics a half-dead TCP socket. */
  setHang(on: boolean): void
  /** How many getUpdates requests the mock has received (a reconnect = a new request). */
  getUpdatesCount(): number
  /** Make the next N file downloads fail with a socket reset (simulates the ~10% transient "fetch failed"). */
  failNextDownloads(n: number): void
  /** Delay the next N downloads, allowing deterministic in-flight flush tests. */
  delayNextDownloads(n: number, ms: number): void
  holdDownload(): { started: () => boolean; resume: () => void }
  setDownloadBytes(bytes: Buffer): void
  close(): Promise<void>
}

export async function startMockTelegram(
  interceptPoll?: (req: express.Request, res: express.Response) => boolean,
  interceptSend?: (req: express.Request, res: express.Response) => boolean,
): Promise<MockTelegram> {
  const app = express()
  const documents: Buffer[] = []
  const documentResponses: number[] = []
  const textReceipts:MockTelegram['textReceipts']={send:[],edit:[]}
  app.post('/bot:token/sendDocument', express.raw({type:'multipart/form-data', limit:'30mb'}), async (req, res) => {
    // Grammy's multipart writer uses an unquoted filename. Split its
    // synthetic wire request on the actual boundary without UTF-8 decoding.
    const boundary=req.headers['content-type']!.split('boundary=')[1]
    const parts=req.body.toString('latin1').split('--'+boundary)
    const chat=parts.find((p:string)=>p.includes('name="chat_id"'))?.split('\r\n\r\n')[1].trim()
    const part=parts.find((p:string)=>p.includes(';filename='))
    if (!chat || !part) {res.status(400).end();return}
    documents.push(Buffer.from(part.slice(part.indexOf('\r\n\r\n')+4,-2),'latin1'))
    const error = documentResponses.shift()
    if (error) {
      res.status(error).json({ok:false, error_code:error, description:'rejected',parameters:{retry_after:0}})
      return
    }
    res.json({ok:true,result:{message_id:documents.length,chat:{id:Number(chat)},document:{file_id:'fixture'}}})
  })
  app.use(express.json())
  const pending: TgUpdate[] = []
  const sentMsgs: Array<{ chat_id: string; text: string; reply_markup?:any }> = []
  const actions: Array<{ chat_id: string; action: string }> = []
  let hang = false
  let sendFailures = 0, sendAttempts = 0
  let acceptFailedSend = false
  let getUpdatesCount = 0
  let downloadFailures = 0  // when >0, the next N file downloads abort (transient-failure injection)
  let delayedDownloads = 0
  let hold: (()=>Promise<void>)|undefined
  let downloadDelayMs = 0
  let fileBytes=Buffer.from('MOCKIMGBYTES')

  // grammy posts to ${apiRoot}/bot<token>/<method>
  app.post('/bot:token/getUpdates', (req, res) => {
    getUpdatesCount++
    if (interceptPoll?.(req, res)) return
    // Hang mode: never respond → the request stays open until the CLIENT aborts it.
    // This IS a half-dead TCP socket — the exact symptom we're reproducing.
    if (hang) return
    const offset = Number(req.body?.offset ?? 0)
    const ready = pending.filter(u => (u.update_id ?? 0) >= offset)
    if (ready.length > 0) {
      res.json({ ok: true, result: ready })
    } else {
      // No backlog → short delay then empty (mimics long-poll without blocking tests).
      setTimeout(() => res.json({ ok: true, result: [] }), 80)
    }
  })
  app.post('/bot:token/sendMessage', (req, res) => {
    sendAttempts++
    if (interceptSend?.(req, res)) return
    if (sendFailures > 0) {
      sendFailures--
      if (acceptFailedSend) sentMsgs.push({ chat_id: String(req.body?.chat_id ?? ''), text: String(req.body?.text ?? '') })
      res.destroy()
      return
    }
    sentMsgs.push({ chat_id: String(req.body?.chat_id ?? ''), text: String(req.body?.text ?? ''),...(req.body?.reply_markup?{reply_markup:req.body.reply_markup}:{}) })
    if(textReceipts.send.length)return void res.json({ok:true,result:textReceipts.send.shift()})
    res.json({ ok: true, result: { message_id: sentMsgs.length, date: Math.floor(Date.now() / 1000), chat: { id: req.body?.chat_id }, text: req.body?.text } })
  })
  app.post('/bot:token/editMessageText', (req, res) => {
    const index = Number(req.body?.message_id) - 1
    if (sentMsgs[index]) {
      sentMsgs[index].text = String(req.body?.text ?? '')
      if(req.body?.reply_markup)sentMsgs[index].reply_markup=req.body.reply_markup
    }
    if(textReceipts.edit.length)return void res.json({ok:true,result:textReceipts.edit.shift()})
    res.json({ ok: true, result: { message_id: Number(req.body?.message_id), chat: { id: req.body?.chat_id }, text: req.body?.text } })
  })
  app.post('/bot:token/sendChatAction', (req, res) => {
    actions.push({ chat_id: String(req.body?.chat_id ?? ''), action: String(req.body?.action ?? '') })
    res.json({ ok: true, result: true })
  })
  app.post(['/bot:token/answerCallbackQuery','/bot:token/editMessageReplyMarkup'],(_req,res)=>res.json({ok:true,result:true}))
  app.post('/bot:token/getFile', (req, res) => {
    res.json({ ok: true, result: { file_id: req.body?.file_id, file_path: 'mock/file.bin' } })
  })
  // File download (apiRoot-routed when TELEGRAM_API_ROOT is set): return fixed bytes.
  // Injection: while downloadFailures>0, reset the socket → the daemon's fetch()
  // rejects with "fetch failed" (the exact transient symptom downloadAttachment retries on).
  app.get(/^\/file\/bot.*/, async (_req, res) => {
    if (hold) {
      const wait=hold
      hold=undefined
      await wait()
    }
    if (downloadFailures > 0) {
      downloadFailures--
      res.destroy()
      return
    }
    if (delayedDownloads > 0) {
      delayedDownloads--
      await new Promise(resolve => setTimeout(resolve, downloadDelayMs))
    }
    res.setHeader('content-type', 'application/octet-stream')
    res.end(fileBytes)
  })
  // anchorOffsetIfFresh uses offset:-1 — handled by the same getUpdates route above.

  const http: HttpServer = createServer(app)
  await new Promise<void>(r => http.listen(0, '127.0.0.1', r))
  const port = (http.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    documents, documentResponses, textReceipts,
    port,
    failNextSends: (n, accepted = false) => { sendFailures = n; acceptFailedSend = accepted },
    sendAttempts: () => sendAttempts,
    push: u => pending.push(u),
    setDownloadBytes: bytes => {fileBytes=bytes},
    sent: () => sentMsgs,
    chatActions: () => actions,
    setHang: (on: boolean) => { hang = on },
    getUpdatesCount: () => getUpdatesCount,
    holdDownload: () => {
      let started=false
      let resume!:()=>void
      const wait=new Promise<void>(resolve=>{resume=resolve})
      hold=()=>{started=true;return wait}
      return {started:()=>started,resume}
    },
    failNextDownloads: (n: number) => { downloadFailures = n },
    delayNextDownloads: (n: number, ms: number) => {
      delayedDownloads = n
      downloadDelayMs = ms
    },
    close: () => new Promise<void>(r => http.close(() => r())),
  }
}

export interface Daemon {
  port: number
  dataDir: string
  proc: ChildProcess
  baseUrl: string
  stop(): Promise<void>
}

async function getFreePort(): Promise<number> {
  const srv = createServer()
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as AddressInfo).port
  await new Promise<void>(r => srv.close(() => r()))
  return port
}

export async function startDaemon(opts: {
  stateDir?: string
  captureFixture?: string
  inboxConfig?:string
  apiRoot: string
  ownerChatId?: string
  pollTimeout?: number
  pollHardTimeoutMs?: number
  initialState?: Record<string, unknown>
}): Promise<Daemon> {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-daemon-test-'))
  if(opts.inboxConfig)writeFileSync(join(dataDir,'copyparty-inbox.json'),opts.inboxConfig)
  const port = await getFreePort()
  const ownerChatId = opts.ownerChatId ?? '12345'
  const pollTimeout = opts.pollTimeout ?? 1
  // Omit the key entirely (not 0) unless the test sets it → exercises the real default path.
  const hardLine = opts.pollHardTimeoutMs !== undefined ? `    poll_hard_timeout_ms: ${opts.pollHardTimeoutMs}\n` : ''
  // Two-bucket data, same as prod: config.yaml (non-secret port/poll) +
  // secrets.yaml (token/owner) in the config dir the daemon resolves via
  // KA_CONFIG_DIR. state.json/log/pid stay in KA_DAEMON_DATA_DIR. Here both
  // point at dataDir so the test exercises the real resolution path.
  writeFileSync(join(dataDir, 'config.yaml'),
    `channels:\n  telegram:\n    port: ${port}\n    poll_timeout: ${pollTimeout}\n${hardLine}`)
  writeFileSync(join(dataDir, 'secrets.yaml'),
    `channels:\n  telegram:\n    token: "test-token"\n    owner_chat_id: "${ownerChatId}"\n`)
  if (opts.initialState) writeFileSync(join(dataDir, 'state.json'), JSON.stringify(opts.initialState))
  // Two launch modes, SAME assertions:
  //  - default (source): node --experimental-strip-types channel-core/main.ts,
  //    platform plugin via KA_PLATFORM_MODULE (matches start.sh in source tree).
  //  - bundle (KA_TEST_DAEMON_BUNDLE set): node <bundle>.mjs — the deployed
  //    esbuild artifact (platform baked in). Proves the bundle is behavior-equal.
  const bundle = process.env.KA_TEST_TELEGRAM_BUNDLE || process.env.KA_TEST_DAEMON_BUNDLE
  let cmd: string[]
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    TELEGRAM_API_ROOT: opts.apiRoot,
    // A private host's socket marker must not change the mock HTTP transport.
    KA_HOME: opts.inboxConfig && process.env.KA_HOME || dataDir,
    KA_STATE_DIR: opts.stateDir || join(opts.inboxConfig && process.env.KA_HOME || dataDir, 'state'),
    KA_CONFIG: join(dataDir, 'config.yaml'),
    KA_DAEMON_DATA_DIR: dataDir,
    CODEX_HOME: join(dataDir,'codex-fixture'),
    KA_CONFIG_DIR: dataDir,
  }
  if (opts.captureFixture) {
    env.KA_HOME = opts.captureFixture
    writeFileSync(env.KA_CONFIG, readFileSync(env.KA_CONFIG, 'utf8').replace('channels:\n',
      'knowledge_base_path: ' + JSON.stringify(join(dataDir, 'memory')) + '\nchannels:\n  capture: [codex-main]\n'))
  }
  if (bundle) {
    cmd = ['node', bundle]
  } else {
    cmd = ['node', '--experimental-strip-types', join(PKG_DIR, '..', 'core', 'src', 'main.ts')]
    env.KA_PLATFORM_MODULE = join(PKG_DIR, 'telegram-platform.ts')
  }
  const proc = spawn(cmd[0], cmd.slice(1), { cwd: PKG_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] })
  // Surface daemon stderr on failure (commented out by default to keep test
  // output clean; uncomment when debugging).
  // proc.stderr?.on('data', d => process.stderr.write(`[daemon] ${d}`))

  const baseUrl = `http://127.0.0.1:${port}`
  // Wait for /api/status to answer.
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/status`)
      if (r.ok) break
    } catch {}
    await new Promise(r => setTimeout(r, 100))
  }
  return {
    port, dataDir, proc, baseUrl,
    stop: () => new Promise<void>(resolve => {
      const finish = () => { try { rmSync(dataDir, { recursive: true, force: true }) } catch {}; resolve() }
      if (proc.exitCode !== null || proc.signalCode !== null) return finish()
      const fallback = setTimeout(() => proc.kill('SIGKILL'), 6_000)
      proc.once('exit', () => { clearTimeout(fallback); finish() })
      proc.kill('SIGTERM')
    }),
  }
}

// ── MCP client ──────────────────────────────────────────────────────────────
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

export interface ChannelClient {
  client: Client
  /** notifications/claude/channel payloads received, in order. */
  received: Array<{ content: string; meta: Record<string, string> }>
  close(): Promise<void>
}

export async function connectClient(baseUrl: string, name: string, toolsOnly = false): Promise<ChannelClient> {
  const received: Array<{ content: string; meta: Record<string, string> }> = []
  const mode = toolsOnly ? '&mode=tools' : ''
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp?name=${name}${mode}`))
  const client = new Client({ name: `test-${name}`, version: '0.0.0' }, { capabilities: {} })
  client.fallbackNotificationHandler = async (n: any) => {
    if (n?.method === 'notifications/claude/channel') {
      received.push({ content: n.params?.content, meta: n.params?.meta })
    }
  }
  await client.connect(transport)
  return {
    client, received,
    close: async () => { try { await client.close() } catch {} },
  }
}

/** Poll until predicate true or timeout. */
export async function waitFor(pred: () => boolean|Promise<boolean>, ms = 4000, step = 50): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await pred()) return true
    await new Promise(r => setTimeout(r, step))
  }
  return pred()
}
