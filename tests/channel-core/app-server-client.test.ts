import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AppServerClient } from '../../channels/core/src/codex/app-server-client.ts'

const fake = fileURLToPath(new URL('../codex-app-server/fake-app-server.mjs', import.meta.url))

function makeClient(t: TestContext, statePath: string, extra: Record<string, unknown> = {}): AppServerClient {
  const client = new AppServerClient({
    command: process.execPath,
    args: [fake],
    env: { ...process.env, FAKE_CODEX_STATE: statePath },
    // Includes Node startup under parallel builds. No test here exercises a
    // request deadline. Reap the peer even if initialization or an assertion fails.
    requestTimeoutMs: 3000,
    ...extra,
  })
  t.after(() => client.stop())
  return client
}

function waitForNotification(client: AppServerClient, method: string): Promise<any> {
  return new Promise(resolve => {
    const listener = (message: any) => {
      if (message.method !== method) return
      client.off('notification', listener)
      resolve(message.params)
    }
    client.on('notification', listener)
  })
}

test('a peer closing stdin rejects the request without crashing the daemon', {
  skip: process.platform === 'win32', timeout: 8000,
}, async t => {
  const client = new AppServerClient({
    command: process.execPath,
    args: ['-e', `
      require('node:fs').closeSync(0)
      console.log(JSON.stringify({method:'reader/closed'}))
      setTimeout(() => process.exit(0), 1500)
    `],
    requestTimeoutMs: 3000,
  })
  t.after(() => client.stop())
  const closed = waitForNotification(client, 'reader/closed')
  await client.start()
  await closed
  await assert.rejects(client.request('initialize', {}), /EPIPE|ECONNRESET|not writable/)
})

test('unavailable socket rejects connect without an unhandled readline error', async () => {
  const client = new AppServerClient({ socketPath: join(tmpdir(), `absent-${process.pid}`, 'test.sock') })
  await assert.rejects(client.start(), /ENOENT/)
})

test('production client initializes, runs a turn, and resumes a durable thread', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-channel-codex-'))
  const statePath = join(dir, 'state.json')
  const first = makeClient(t, statePath)
  await first.start()
  await first.initialize()
  const started = await first.request('thread/start', { cwd: dir, ephemeral: false })
  const completed = waitForNotification(first, 'turn/completed')
  await first.request('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'hello' }] })
  assert.equal((await completed).turn.status, 'completed')
  await first.stop()

  const second = makeClient(t, statePath)
  await second.start()
  await second.initialize()
  const resumed = await second.request('thread/resume', { threadId: started.thread.id })
  assert.equal(resumed.thread.id, started.thread.id)
})

test('production client answers approval requests', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-channel-approval-'))
  const client = makeClient(t, join(dir, 'state.json'), {
    serverRequestHandler: async (request: any) => {
      assert.equal(request.method, 'item/commandExecution/requestApproval')
      return { decision: 'accept' }
    },
  })
  await client.start()
  await client.initialize()
  const started = await client.request('thread/start', { cwd: dir, ephemeral: true })
  const observed = waitForNotification(client, 'approval/observed')
  await client.request('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'approve-me' }] })
  assert.equal((await observed).decision, 'accept')
})

test('production client recovers after malformed server output', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-channel-malformed-'))
  const client = makeClient(t, join(dir, 'state.json'))
  await client.start()
  await client.initialize()
  const protocolError = new Promise<Error>(resolve => client.once('protocol-error', resolve))
  const stillAlive = waitForNotification(client, 'test/still-alive')
  await client.request('test/emit-malformed', {})
  assert.match((await protocolError).message, /invalid app-server JSON/)
  assert.deepEqual(await stillAlive, { ok: true })
})
