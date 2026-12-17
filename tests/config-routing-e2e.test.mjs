import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const run = promisify(execFile)

test('KB-less host preserves sidecar files and does not activate or require KB', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'routing-disabled-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const cfg = s => join(dir, 'config', s)
  const opts = {env:{PATH:process.env.PATH, HOME:process.env.HOME, KA_HOME:dir, KA_CONFIG_DIR:cfg(''),
    KA_CLAUDE_SETTINGS:join(dir,'settings.json'), KA_STATE_DIR:join(dir,'state')}, timeout:20000}
  await run('/bin/bash', [resolve('install.sh'),'--only','ka'], opts)
  mkdirSync(cfg('antigravity-tools'), {recursive:true})
  const fixed = {'kb-disabled':'', 'copyparty-inbox.json':'{}\n',
    'antigravity-tools/fixture.json':'{}\n', 'cron.yaml':'jobs: []\n'}
  for (const [name, body] of Object.entries(fixed)) writeFileSync(cfg(name), body)
  writeFileSync(cfg('config.yaml'), 'channel_kind: lark\nknowledge_base_path: ~/demo\n' +
    'distiller: {runtime: cc, interval: 60m}\nretrieval: {mode: fts5}\n')
  const migrate = async () => JSON.parse((await run(join(dir,'shared/bin/ka'),
    ['config','migrate','--readers-reloaded','--execute'], {...opts,cwd:dir})).stdout)
  const result = await migrate()
  assert.equal(result.changed, true)
  assert.deepEqual(result.services, [])
  assert.equal((await migrate()).changed, false)
  for (const [name, body] of Object.entries(fixed)) assert.equal(readFileSync(cfg(name),'utf8'), body)
  const text = readFileSync(cfg('config.yaml'),'utf8')
  assert.match(text, /^  distill:/m)
  assert.doesNotMatch(text, /interval|enabled/)
  assert.equal(result.manager,'standalone')
})

for (const kind of ['telegram', 'lark']) {
  test(kind + ': installed CLI migration preserves real turn authorization and runner destination', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'routing-e2e-'))
    t.after(() => rmSync(dir, {recursive:true, force:true}))
    const at = s => join(dir, s)
    const deliveries = []
    const requests = []
    const server = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'GET' && req.url === '/api/status') {
        res.end(JSON.stringify({memory:{rss_bytes:1},cpu:{user_us:0,system_us:0},runtime_targets: [
          {name:'first', runtime:'antigravity', alive:true},
          {name:'second', runtime:'codex', alive:true},
        ]}))
        return
      }
      if (req.url === '/api/search' || req.url.startsWith('/api/reindex')) {
        requests.push(req.url)
        res.end(JSON.stringify({ok:true,results:[],elapsed_ms:1}))
        return
      }
      let body = ''
      for await (const part of req) body += part
      deliveries.push([req.method, req.url, JSON.parse(body).content])
      res.end(JSON.stringify({ok:true, name:'second', delivery:'sent'}))
    })
    server.listen(0, '127.0.0.1')
    t.after(() => server.close())
    await once(server, 'listening')
    const env = { PATH:process.env.PATH, HOME:dir, KA_HOME:dir, KA_CONFIG_DIR:at('config'),
      KA_STATE_DIR:at('state'), KA_CRON_LOG_DIR:at('logs'), KA_CRON_LOCK_DIR:at('locks'),
      KA_CLAUDE_SETTINGS:at('settings.json'), TMUX_BIN:'/bin/false', TMUX_TMPDIR:dir,
      NO_PROXY:'127.0.0.1', NO_COLOR:'1' }
    const opts = {env, cwd:dir, timeout:20000}
    await run('/bin/bash', [resolve('install.sh'),'--only','ka'], {...opts, cwd:process.cwd()})
    for (const path of ['kb/core','memory','state']) mkdirSync(at(path), {recursive:true})
    symlinkSync(resolve('kb/core/dist'), at('kb/core/dist'))
    const file = at('config/config.yaml')
    const catalog = at('config/cron.yaml')
    const cron = 'jobs:\n  - name: demo\n    kind: inject-prompt\n    mate: second\n' +
      '    schedule: "daily 07:00"\n    command: /synthetic\n'
    const channel = '  ' + kind + ':\n    port: ' + server.address().port + '\n'
    const port = server.address().port
    writeFileSync(file, 'channel_kind: ' + kind + '\nknowledge_base_path: ' + JSON.stringify(at('memory')) +
      '\ndistiller:\n  runtime: codex\n  source: turns\n  parallelism: 3\nretrieval:\n  mode: fts5\n  daemon:\n    port: ' + port +
      '\nstate_dir: ' + JSON.stringify(at('state')) + '\nchannels:\n  capture:\n    - first\n' +
      '  inject: [first]\n' + channel + 'memory: {frozen_snapshot: true, other: keep}\n')
    writeFileSync(catalog, cron)
    const ka = async (...args) => JSON.parse((await run(at('shared/bin/ka'), args, opts)).stdout)
    const emit = async (mate, source, turn) => {
      const data = {mate,source,turn,session:'shared',user:'synthetic',assistant:'fixture'}
      const code = 'import {recordTurn} from "./kb/core/dist/capture-turn-cli.js";console.log(await recordTurn(JSON.parse(process.argv[1])))'
      return (await run(process.execPath, ['--input-type=module','-e',code,JSON.stringify(data)], opts)).stdout.trim()
    }
    const migrate = ['config','migrate']
    writeFileSync(at('queries.json'), JSON.stringify([{query:'synthetic',expect:['demo']}]))
    const execute = [...migrate,'--readers-reloaded','--execute']
    const expected = []
    for (const phase of ['old','new']) {
      const before = phase === 'old'
      const policy = await ka('kb','capture','status','--json')
      assert.equal(policy.executor, 'codex')
      assert.equal(policy.source, 'turns')
      const endpoint = await run('/bin/bash', ['-c','source shared/ops/common.sh && ka_kb_retrieval_port'], opts)
      assert.equal(endpoint.stdout.trim(), String(port))
      await ka('kb','benchmark',at('queries.json'),'fts5')
      await ka('kb','reindex','--mode','fts5')
      assert.deepEqual(requests.splice(0), ['/api/search','/api/reindex?mode=fts5'])
      const read = async key => (await run(process.execPath, ['kb/core/dist/config-cli.js', key], opts)).stdout.trim()
      assert.equal(await read('kb-path'), at('memory'))
      assert.equal(await read('workspace-path'), dir)
      assert.equal(policy.capture_key, before ? 'channels.capture' : 'kb.capture.mates')
      assert.deepEqual(policy.mates.map(m => m.name), ['first'])
      for (const source of ['codex','antigravity']) {
        assert.equal(await emit('first',source,phase), 'saved')
        assert.equal(await emit('second',source,phase), 'excluded')
      }
      await run('/bin/bash', [at('cron/ops/cron-run.sh'),'demo','--foreground'], opts)
      expected.push(['POST','/api/runtimes/active/second/deliver','/synthetic'])
      assert.deepEqual(deliveries, expected)
      const preview = await ka(...migrate)
      assert.equal(preview.changed, before)
      assert.deepEqual(preview.fields, before ? ['kb.path','kb.distill','kb.retrieval'] : [])
      assert.deepEqual(preview.removed, before ? ['memory.frozen_snapshot'] : [])
      assert.equal((await ka(...execute)).changed, before)
      assert.equal(readFileSync(catalog,'utf8'), cron)
      assert.ok(readFileSync(file,'utf8').includes(channel))
      assert.ok(readFileSync(file,'utf8').includes('memory: {other: keep}'))
      assert.doesNotMatch(readFileSync(file,'utf8'), /^(knowledge_base_path|distiller|retrieval):/m)
      assert.deepEqual(deliveries, expected)
    }
    assert.equal((await ka('kb','capture','status','--json')).total,4)
  })
}
