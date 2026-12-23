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
  const tg = await startMockTelegram()
  const calls: string[] = []
  let interrupted=false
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
  await mkdir(join(dir, 'config'))
  const job = (name: string, extra = '') => '  - name: ' + name + '\n    kind: inject-prompt\n    schedule: "daily 07:00"\n    enabled: true\n    command: "synthetic"\n' + extra
  const catalog = (extra = '') => writeFile(join(dir, 'config/cron.yaml'),
    'jobs:\n' + job('fixture', extra) + job('second', '    mate: "two"  # independent\n'))
  await catalog()
  const config = join(dir, 'config/config.yaml')
  const setTargets = (names: string[]) => writeFile(config, JSON.stringify({channels:{inject:names}}))
  daemon = await startDaemon({apiRoot:tg.url, stateDir:dir})
  t.after(() => daemon.stop())
  const post = (url: string, body: object) => fetch(daemon.baseUrl + url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const generations = new Map<string, string>()
  const run = async (name = 'fixture') => {
    // Real hosts renew their registration; don't let the fake hosts expire
    // between the negative routing cases on slow CI runners.
    for (const [mate, generation] of generations) {
      assert.ok((await post('/api/runtimes/antigravity/' + mate, { generation })).ok)
    }
    return promisify(execFile)('bash', [join(root, 'cron/ops/cron-run.sh'), name, '--foreground'], {
      env: { PATH: process.env.PATH, HOME: dir, KA_HOME: dir, KA_STATE_DIR: dir, KA_CHANNEL_PORT: String(daemon.port) },
      timeout: 12000,
    })
  }
  for (const name of ['one', 'two']) {
    const generation = randomUUID()
    const host = createServer((req, res) => {
      req.resume()
      if (req.url === '/status') return res.end(JSON.stringify({ name, generation, alive:true, id:name, cwd:dir, model:'gemini-test' }))
      if (req.url !== '/turn') { res.writeHead(404).end(); return }
      calls.push(name)
      if(interrupted)return res.end('{"kind":"start"}\n{"kind":"final","text":"partial notice","interrupted":true}\n')
      res.end('{"kind":"start"}\n{"kind":"final","text":"synthetic answer"}\n')
    })
    await new Promise<void>(ready => host.listen(join(sockets, name + '.sock'), ready))
    hosts.push(host)
    generations.set(name, generation)
  }
  await setTargets(['one', 'two'])
  tg.failNextSends(2, false)
  await assert.rejects(run(), (e: any) => e.code === 1 && /only some destinations confirmed/.test(e.stdout + e.stderr))
  assert.deepEqual(calls, ['one','two'])
  assert.equal(tg.sendAttempts(), 3, 'no ACP error echo after a lost final')
  assert.equal(tg.sent().length, 1)
  await setTargets(['one', 'one'])
  await run()
  assert.deepEqual(calls, ['one','two','one'])
  assert.ok((await post('/api/runtimes/active/held/session-switch', {action:'begin-new',cwd:dir})).ok)
  await setTargets(['held'])
  await assert.rejects(run(), (e: any) => e.code === 1 && /not resubmitted/.test(e.stdout + e.stderr))
  assert.equal(calls.length, 3)
  // Malformed legacy YAML must not yield a partial recipient list.
  for (const text of ['channels: {inject: [one], inject: [two]}', 'channels: {inject: [one]', 'channels: {inject: [one, "bad/name"]}']) {
    await writeFile(config, text)
    await assert.rejects(run(), {code: 1})
  }
  await setTargets(['two'])
  for (const mate of ['', 'one,two', 'one#two', '../one', 'one\n    mate: two']) {
    await catalog('    mate: ' + mate + '\n')
    await assert.rejects(run(), {code: 65})
  }
  await catalog('    mate: held\n')
  await assert.rejects(run(), {code: 1})
  assert.equal(calls.length, 3, 'invalid or held targets must not fall back')
  await catalog('    mate: one\n')
  await run()
  await catalog('    mate: bad/path\n')
  await writeFile(config, 'channels: {inject: [')
  await run('second')
  assert.deepEqual(calls.slice(3), ['one', 'two'])
  interrupted=true
  await assert.rejects(run('second'),{code:1})
  assert.deepEqual(calls.slice(5),['two'])
  assert.equal(tg.sent().filter(m=>m.text.includes('partial notice')).length,1)
})
