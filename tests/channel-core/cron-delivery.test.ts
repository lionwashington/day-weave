import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startDaemon, startMockTelegram } from '../../channels/telegram/tests/harness.ts'

test('cron → real Channel → synthetic ACP: lost send, mixed recipients and held route never report success', async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const dir = await mkdtemp(join(tmpdir(), 'delivery-'))
  const sockets = join(dir, 'antigravity')
  const prior = process.env.KA_STATE_DIR
  const tg = await startMockTelegram()
  const calls: string[] = []
  const hosts: ReturnType<typeof createServer>[] = []
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  t.after(async () => {
    await daemon?.stop()
    for (const host of hosts) { host.closeAllConnections(); host.close() }
    await tg.close()
    await rm(dir, { recursive: true, force: true })
  })
  await mkdir(sockets)
  for (const part of ['shared', 'workshop', 'cron']) await symlink(join(root, part), join(dir, part))
  await mkdir(join(dir, 'kb/core/dist'), { recursive: true })
  await mkdir(join(dir, 'config'))
  await writeFile(join(dir, 'config/cron.yaml'), 'jobs:\n  - name: fixture\n    kind: inject-prompt\n    schedule: "daily 07:00"\n    enabled: true\n    command: "synthetic"\n')
  const config = join(dir, 'kb/core/dist/config-cli.js')
  const setTargets = (names: string[]) => writeFile(config, 'console.log(' + JSON.stringify(names.join('\n')) + ')')
  daemon = await (async () => {
    process.env.KA_STATE_DIR = dir
    try { return await startDaemon({ apiRoot: tg.url }) }
    finally {
      if (prior === undefined) delete process.env.KA_STATE_DIR
      else process.env.KA_STATE_DIR = prior
    }
  })()
  t.after(() => daemon.stop())
  const post = (url: string, body: object) => fetch(daemon.baseUrl + url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const run = () => promisify(execFile)('bash', [join(root, 'cron/ops/cron-run.sh'), 'fixture', '--foreground'], {
    env: { PATH: process.env.PATH, HOME: dir, KA_HOME: dir, KA_STATE_DIR: dir, KA_CHANNEL_PORT: String(daemon.port) },
    timeout: 12000,
  })
  for (const name of ['one', 'two']) {
    const generation = randomUUID()
    const host = createServer((req, res) => {
      req.resume()
      if (req.url === '/status') return res.end(JSON.stringify({ name, generation, alive:true, id:name, cwd:dir, model:'gemini-test' }))
      if (req.url !== '/turn') { res.writeHead(404).end(); return }
      calls.push(name)
      res.end('{"kind":"start"}\n{"kind":"final","text":"synthetic answer"}\n')
    })
    await new Promise<void>(ready => host.listen(join(sockets, name + '.sock'), ready))
    hosts.push(host)
    assert.ok((await post('/api/runtimes/antigravity/' + name, { generation })).ok)
  }
  await setTargets(['one', 'two'])
  tg.failNextSends(2, false)
  await assert.rejects(run(), (e: any) => e.code === 1 && /only some destinations confirmed/.test(e.stdout + e.stderr))
  assert.deepEqual(calls, ['one','two'])
  assert.equal(tg.sendAttempts(), 3, 'no ACP error echo after a lost final')
  assert.equal(tg.sent().length, 1)
  await setTargets(['one'])
  await run()
  assert.deepEqual(calls, ['one','two','one'])
  assert.ok((await post('/api/runtimes/active/held/session-switch', {action:'begin-new',cwd:dir})).ok)
  await setTargets(['held'])
  await assert.rejects(run(), (e: any) => e.code === 1 && /not resubmitted/.test(e.stdout + e.stderr))
  assert.equal(calls.length, 3)
})
