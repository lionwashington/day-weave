import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const repo = fileURLToPath(new URL('..', import.meta.url))

// Exercise the installed entry point. No host tmux, transport, scheduler,
// model, editor, manager, hook settings or credentials inside the fixture.
function fixture(t, kind = 'telegram') {
  const root = mkdtempSync(join(tmpdir(), 'cli-contract-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  const journal = join(root, 'calls')
  const put = (file, body) => writeFileSync(join(root, file), body, { mode: 0o755 })
  mkdirSync(bin)
  const env = {
    PATH: bin + ':' + process.env.PATH, NO_COLOR: '1', KA_HOME: root,
    KA_CLAUDE_SETTINGS: join(root, 'settings.json'), TMUX_TMPDIR: root,
    KA_CRON_LOG_DIR: join(root, 'logs'),
    EDITOR: join(bin, 'test-editor'), KA_CONFIG_DIR: join(root, 'config'),
    KA_STATE_DIR: join(root, 'state'), TMUX_BIN: join(bin, 'tmux'),
  }
  const install = spawnSync('bash', [join(repo, 'install.sh'), '--only', 'ka'],
    { env: { ...process.env, ...env }, encoding: 'utf8' })
  assert.equal(install.status, 0, install.stderr)
  assert.match(install.stdout, /no channel deployment/)
  assert.doesNotMatch(install.stdout, /daemon is started|persisted to config.yaml/)
  for (const name of ['curl', 'tmux', 'sudo', 'systemctl', 'launchctl', 'crontab', 'test-editor', 'lsof']) {
    put('bin/' + name, '#!/bin/sh\necho blocked >> "$KA_HOME/calls"\nexit 99\n')
  }
  put('shared/ops/native-services.py', 'import os, sys\nwith open(os.environ["KA_HOME"]+"/calls","a") as f: print(*sys.argv[1:], file=f)\n')
  put('config/config.yaml', 'channel_kind: ' + kind + '\nchannels:\n  ' + kind + ':\n    port: 1\n')
  put('config/workshop.yaml', 'session: isolated\nruntime: codex\nmates:\n  - name: first\n    main: true\n    cwd: ' + root +
    '\n  - name: optional\n    default: false\n    cwd: ' + root + '\n')
  const call = (...args) => {
    const result = spawnSync(join(root, 'shared/bin/ka'), args, { cwd: root, env, encoding: 'utf8', timeout: 10000 })
    assert.ifError(result.error)
    return result
  }
  return { root, put, call, journal, env }
}

const migrate = ['config', 'migrate']
const applyRoutes = [...migrate, '--readers-reloaded', '--execute']

test('installed routing upgrade: preview, guarded activation, backup and second run without KB', t => {
  const { root, put, call, journal, env } = fixture(t, 'lark')
  put('config/kb-disabled', '')
  const before = 'channel_kind: lark\r\nchannels:\r\n  capture: [alpha, alpha]\r\n  inject: [old]\r\n' +
    '  # keep me\r\n  lark:\r\n    port: 1234\r\nprivate: "canary"\r\n'
  const read = path => readFileSync(join(root, path), 'utf8')
  const cfg = 'config/config.yaml'
  put(cfg, before)
  const preview = call(...migrate)
  assert.equal(preview.status, 0, preview.stderr)
  assert.doesNotMatch(preview.stdout, /canary|alpha/)
  assert.equal(JSON.parse(preview.stdout).changed, true)
  assert.notEqual(call(...migrate, '--execute').status, 0)
  env.DRY_RUN = '1'
  assert.notEqual(call(...applyRoutes).status, 0)
  delete env.DRY_RUN
  assert.equal(read(cfg), before)
  const applied = call(...applyRoutes)
  assert.equal(applied.status, 0, applied.stderr)
  assert.doesNotMatch(applied.stdout, /canary|alpha/)
  const backup = join('state', JSON.parse(applied.stdout).backup)
  assert.equal(read(backup), before)
  assert.equal(statSync(join(root, backup)).mode & 0o777, 0o600)
  assert.equal(statSync(join(root, cfg)).mode & 0o777, 0o600)
  assert.equal(read(cfg), before.replace('  capture: [alpha, alpha]\r\n  inject: [old]\r\n', '')
    .replace('channels:', 'kb:\r\n  capture:\r\n    mates: ["alpha"]\r\nchannels:'))
  assert.equal(JSON.parse(call(...applyRoutes).stdout).changed, false)
  assert.equal(existsSync(journal), false)
})

test('routing migration never infers a target or broadens malformed consent', t => {
  const { root, put, call, journal } = fixture(t)
  const cfg = 'config/config.yaml'
  function refused(before) {
    put(cfg, before)
    const r = call(...applyRoutes)
    assert.notEqual(r.status, 0)
    assert.doesNotMatch(r.stdout + r.stderr, /canary/)
    assert.equal(readFileSync(join(root, cfg), 'utf8'), before)
    return r.stderr
  }
  const old = 'channels:\n  capture: [canary]\n  inject: [first, optional]\n'
  assert.match(refused(old + 'kb:\n  capture:\n    mates: []\n'), /conflict/)
  for (const extra of ['kb: null\n','kb: {}\n','channels: {}\n','extra: [canary\n']) refused(old + extra)
  refused('channels:\n  capture: [canary, false]\n')
  mkdirSync(join(root, 'kb/core/dist'), {recursive: true})
  put('kb/core/dist/config-cli.js', 'process.exit(0)')
  assert.match(refused(old), /reader/)
  put('kb/core/dist/config-cli.js', 'console.log("channels.capture:none")')
  put('config/cron.yaml', 'jobs:\n  - name: demo\n    enabled: false\n    kind: inject-prompt\n' +
    '    command: canary\n    schedule: "daily 07:00"\n')
  assert.match(refused(old), /mate/)
  put('config/cron.yaml', 'jobs: [canary]\n')
  refused(old)
  assert.equal(existsSync(journal), false)
})

test('installed bundle works via symlink, scheduler PATH and ka-cli cron runner', t => {
  const { root, put, journal, env } = fixture(t)
  assert.equal(existsSync(join(root, 'shared/cli/node_modules')), false)
  const link = join(root, 'bin/ka')
  symlinkSync(join(root, 'shared/bin/ka'), link)
  const minimal = spawnSync(link, ['help', 'kb', 'distill', 'status'], {
    env: { ...env, PATH: join(root, 'bin') }, encoding: 'utf8',
  })
  assert.equal(minimal.status, 0, minimal.stderr)
  assert.match(minimal.stdout, /--json/)
  put('config/cron.yaml', 'version: 1\njobs:\n  - name: demo\n    kind: ka-cli\n' +
    '    schedule: "daily 12:00"\n    command: "workshop startup-plan"\n    enabled: true\n')
  const runner = spawnSync('/bin/bash', [join(root, 'cron/ops/cron-run.sh'), 'demo', '--foreground'], {
    cwd: root, env: { ...env, HOME: process.env.HOME, NVM_DIR: root }, encoding: 'utf8', timeout: 15000,
  })
  assert.equal(runner.status, 0, runner.stderr)
  const log = readFileSync(join(root, 'logs/demo.log'), 'utf8')
  assert.match(log, /exit=0 name=demo manual/)
  assert.match(runner.stdout, /"first"/)
  assert.doesNotMatch(runner.stdout, /"optional"/)
  assert.equal(existsSync(journal), false)
})

test('documented environment defaults reach only the intended arguments', t => {
  const { put, call, env } = fixture(t)
  // Observe the normalized hand-off without starting a runtime or contacting KB.
  put('workshop/ops/workshop-actions.sh', 'echo "$1 dry=$2"\n')
  // Run the real benchmark and fixture parser; stub only the HTTP API.
  put('mock-http.mjs', `globalThis.fetch = async url => Response.json(url.endsWith('/api/status')
    ? { memory: { rss_bytes: 1 }, cpu: { user_us: 0, system_us: 0 } }
    : { ok: true, results: [{ path: "demo.md" }], elapsed_ms: 1 })`)
  env.NODE_OPTIONS = '--import=./mock-http.mjs'
  env.KA_KB_URL = 'http://127.0.0.1:1'
  put('default.json', JSON.stringify([{ query: 'test', expect: ['demo'] }]))
  put('explicit.json', '[]')
  assert.equal(call('kb', 'benchmark').status, 2)
  env.KA_KB_EVAL_FIXTURE = 'default.json'
  const benchmark = (...args) => {
    const result = call('kb', 'benchmark', ...args)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout).reports.map(r => [r.mode, r.queries, r.quality.top1])
  }
  assert.deepEqual(benchmark(), [['fts5', 1, 1], ['embedding', 1, 1]])
  assert.deepEqual(benchmark('explicit.json', 'fts5'), [['fts5', 0, 0]])
  assert.equal(call('workshop', 'stop', 'example').stdout.trim(), 'stop dry=0')
  env.DRY_RUN = '1'
  for (const args of ['start', 'stop', 'restart', 'spawn-mates demo', 'remove-mate demo',
    'new-session demo', 'switch-runtime demo codex']) {
    const [verb, ...rest] = args.split(' ')
    assert.equal(call('workshop', verb, ...rest).stdout.trim(), verb + ' dry=1')
  }
  assert.equal(call('workshop', 'new-session', 'demo', '--recover').status, 2)
  assert.deepEqual(benchmark(), [['fts5', 1, 1], ['embedding', 1, 1]])
})

test('help is inert, even with no socket, disabled KB or missing settings', t => {
  const { put, call, journal } = fixture(t)
  put('config/native-services', 'systemd:v2\n')
  put('config/config.yaml', 'channel_kind: invalid\n')
  put('config/kb-disabled', '')
  for (const [group, verbs] of Object.entries({
    services: 'plan export install apply uninstall status doctor start stop restart',
    channel: 'start stop restart status config hook-report',
    kb: 'start stop restart status distill lint benchmark reindex',
    workshop: 'start stop restart attach status startup-plan check-defaults restore-defaults update-check upgrade codex-check codex-upgrade new-session runtime-status switch-runtime remove-mate spawn-mates peek poke',
    cron: 'add update list status report history run enable disable remove',
  })) {
    for (const verb of verbs.split(' ')) {
      for (const args of [[group, verb, '--help'], ['help', group, verb]]) {
        const r = call(...args)
        assert.equal(r.status, 0, args.join(' ') + ': ' + r.stderr)
        assert.match(r.stdout, new RegExp('ka ' + group))
        assert.match(r.stdout, new RegExp(verb))
        if (group === 'workshop' && ['upgrade', 'codex-upgrade'].includes(verb)) {
          const help = r.stdout.replace(/\s+/g, ' ')
          assert.match(help, /next matching run only rechecks that mate once/)
          assert.match(help, /manually recover only the interrupted mate; never run the installer/)
        }
      }
    }
  }
  for (const group of ['doctor', 'status', 'channel', 'kb', 'services', 'cron', 'workshop']) {
    for (const arg of ['help', '-h', '--help']) assert.equal(call(group, arg).status, 0)
  }
  assert.equal(call('services', 'apply', '--execute', '--help').status, 0)
  assert.equal(call('kb', 'distill', 'status', '-h').status, 0)
  assert.equal(call('kb', 'status', '--typo').status, 2)
  assert.equal(call('kb', 'status').status, 0)
  assert.equal(existsSync(journal), false)
})

test('reject typos, ambiguous scopes and missing values before dispatch; valid scoped calls still dispatch', t => {
  const { root, call, put, journal } = fixture(t)
  for (const cmd of ['cron uninstall --dry-run', 'cron remove one two', 'cron install --only',
    'cron install --only --dry-run', 'cron add --command', 'cron run task --unknown']) {
    assert.equal(call(...cmd.split(' ')).status, 2, cmd)
  }
  assert.match(call('cron', 'install', '--help').stdout, /--only <name>/)
  assert.equal(call('workshop', 'start', '--only', 'first,missing').status, 2)
  put('config/native-services', 'launchd:v2\n')
  for (const cmd of [
    'doctor --fix', 'status --json', 'channel restart --invalid', 'channel config --typo',
    'channel status --foo', 'kb restart --dry-run', 'kb start x', 'kb benchmark a b c',
    'services start --wrong', 'services stop --execute channel', 'services status --execute',
    'services export --execute', 'services install --apply', 'services restart channel --execute --execute',
    'workshop start --only', 'workshop --only=', 'workshop start --only --all',
    'workshop --only first,', 'workshop --only first --all', 'workshop stop --only first',
    'workshop stop --all', 'workshop restart one two', 'workshop stop --yes',
    'workshop codex-check --execute', 'workshop codex-upgrade --recover', 'workshop codex-upgrade first',
    'workshop codex-upgrade --execute --dry-run', 'workshop codex-upgrade --execute --execute',
    'workshop update-check --execute', 'workshop upgrade --runtime unknown', 'workshop upgrade --recover',
    'workshop upgrade --runtime codex --runtime antigravity', 'workshop upgrade --dry-run --execute',
    'workshop new-session first --dry-run --recover', 'workshop switch-runtime first codex --model',
    'workshop start --window --pane', 'workshop start first --only second', 'workshop peek first abc',
    'workshop status --what', 'workshop unknown', 'workshop remove-mate --yes',
    'cron disable demo --exec', 'cron run demo --dry-run',
  ]) {
    const r = call(...cmd.split(' '))
    assert.equal(r.status, 2, cmd + ': ' + r.stderr)
  }
  assert.equal(call('workshop', 'stop', '').status, 2)
  assert.equal(call('services', 'restart', '', '--execute').status, 2)
  const invalid = call('cron', 'add', '--name', 'demo', '--command', 'private-canary', '--bad-flag')
  assert.equal(invalid.status, 2)
  assert.match(invalid.stderr, /ka cron add --help/)
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /private-canary/)
  assert.equal(existsSync(join(root, 'state/service-deployment/pause-all')), false)
  assert.equal(existsSync(journal), false)
  for (const cmd of ['channel restart', 'kb restart', 'services status workshop', 'services restart kb --execute',
    'services plan', 'services apply', 'services apply --execute', 'services restart --execute', 'services doctor']) {
    assert.equal(call(...cmd.split(' ')).status, 0, cmd)
  }
  assert.equal(readFileSync(journal, 'utf8'), 'restart channel\nrestart kb\nstatus workshop\nrestart kb --execute\n' +
    'plan\napply\napply --execute\nrestart --execute\ndoctor\n')
})

test('managed downtime points to the correct owner, manual holds are not missing defaults', t => {
  const { root, put, call } = fixture(t)
  mkdirSync(join(root, 'state/service-deployment'), { recursive: true })
  put('state/service-deployment/pause-mate-first', '')
  put('config/kb-disabled', '')
  put('cron/ops/cron.sh', '#!/bin/sh\nexit 0\n')
  for (const profile of ['systemd', 'launchd']) {
    put('config/native-services', profile + ':v2\n')
    const r = call('status')
    assert.equal(r.status, 2, r.stdout + r.stderr)
    assert.ok(r.stdout.includes(profile))
    assert.match(r.stdout, /paused: first/)
    assert.match(r.stdout, /ka services status workshop/)
    assert.doesNotMatch(r.stdout, /not running: first/)
    const doctor = call('doctor')
    assert.match(doctor.stdout, /ka services status channel/)
    assert.doesNotMatch(doctor.stdout, /daemon\/start\.sh|ka channel start/)
  }
})

function runningMain(put) {
  put('bin/tmux', '#!/bin/sh\ncase "$*" in\n' +
    'has-session*) exit 0;;\n*" -F #S") echo isolated;;\n' +
    '*" -F #{pane_current_path}|"*) echo "$KA_HOME|main";;\n' +
    '*" -F #{@ka_channel}|"*) echo "main|$KA_HOME";;\n*) echo main;;\nesac\n')
}

function doctorFixture(t) {
  const { root, put, call, env } = fixture(t)
  runningMain(put)
  put('config/native-services', 'launchd:v2\n')
  put('config/kb-disabled', '')
  const online = alive => {
    const body = { ok: true, ready: true, inbound_health: 'healthy', channels_online: { main: 1 }, channel_alive: { main: alive } }
    put('bin/curl', "#!/bin/sh\necho '" + JSON.stringify(body) + "'\n")
  }
  online(true)
  const configCli = () => {
    mkdirSync(join(root, 'kb/core/dist'), { recursive: true })
    put('kb/core/dist/config-cli.js', 'console.log(process.env["TEST_" + process.argv[2].toUpperCase()] || "")\n')
  }
  const doctor = status => {
    const r = call('doctor')
    assert.equal(r.status, status, r.stdout + r.stderr)
    return r.stdout
  }
  return { root, put, call, env, doctor, online, configCli }
}

test('doctor and installed migration agree on the retired setting without a KB profile', t => {
  const { root, put, doctor, call } = doctorFixture(t)
  rmSync(join(root, 'config/native-services'))
  const file = 'config/config.yaml'
  const base = readFileSync(join(root, file), 'utf8') + '# frozen_snapshot: true\n'
  const old = base + 'memory:\n  frozen_snapshot: true\n'
  put(file, old)
  assert.match(doctor(0), /memory\.frozen_snapshot is ignored.*ka config migrate/)
  const preview = JSON.parse(call(...migrate).stdout)
  assert.deepEqual(preview.removed, ['memory.frozen_snapshot'])
  assert.deepEqual(preview.services, [])
  assert.equal(readFileSync(join(root, file), 'utf8'), old)
  const result = JSON.parse(call(...applyRoutes).stdout)
  assert.equal(readFileSync(join(root, 'state', result.backup), 'utf8'), old)
  assert.equal(readFileSync(join(root, file), 'utf8'), base)
  assert.doesNotMatch(doctor(0), /memory\.frozen_snapshot/)
  assert.equal(JSON.parse(call(...migrate).stdout).changed, false)
})

test('doctor skips inject checks without an enabled prompt schedule', t => {
  const { put, doctor } = doctorFixture(t)
  // Only a legacy keepalive remains. The stale target is not a delivery route.
  put('config/cron.yaml', 'jobs:\n  - name: channel-daemon-keepalive\n    kind: ka-cli\n' +
    '    schedule: "daily 07:00"\n    command: "channel start"\n')
  put('config/config.yaml', 'channels: {telegram: {port: 1}, inject: [ghost]}\n')
  const inactive = doctor(0)
  assert.match(inactive, /cron mates: skipped/)
  assert.match(inactive, /channels\.inject unused/)
  assert.doesNotMatch(inactive, /ghost/)
  put('config/cron.yaml', 'defaults:\n  enabled: false\njobs:\n' +
    '  - name: disabled\n    schedule: "daily 07:00"\n    kind: inject-prompt\n    command: reminder\n' +
    '  - name: other\n    schedule: "daily 08:00"\n    enabled: true\n    command: "echo inject-prompt"\n')
  const disabled = doctor(0)
  assert.match(disabled, /cron mates: skipped/)
  assert.match(disabled, /inactive prompt without mate/)
  assert.doesNotMatch(disabled, /channels\.inject unused/)
})

test('doctor follows standalone inject defaults, overrides and KB exclusions', t => {
  const { root, put, env, doctor, configCli } = doctorFixture(t)
  rmSync(join(root, 'config/native-services'))
  env.HOME = root
  env.KA_CRON_CONFIG = join(root, 'custom.yaml')
  put('bin/uname', '#!/bin/sh\necho Linux\n')
  put('bin/crontab', '#!/bin/sh\necho "# ka-cron: other"\n')
  configCli()
  const jobs = 'jobs:\n  - name: kb-distill\n    kind: inject-prompt\n    command: brief\n    schedule: "daily 07:00"\n' +
    '  - name: other\n    kind: inject-prompt\n    command: reminder\n    schedule: "daily 08:00"\n'
  put('custom.yaml', jobs + '    enabled: false\n')
  assert.match(doctor(0), /cron mates: skipped/)
  put('custom.yaml', jobs)
  assert.match(doctor(1), /channels\.inject not configured/)
})

test('doctor checks inject targets and live connections for enabled prompt schedules', t => {
  const { put, doctor, online } = doctorFixture(t)
  put('config/cron.yaml', 'defaults:\n  enabled: false\njobs:\n  - name: reminder\n' +
    '    kind: "inject-prompt"\n    schedule: "daily 07:00"\n    command: reminder\n    enabled: yes\n')
  assert.match(doctor(1), /channels\.inject not configured/)
  const inject = names => put('config/config.yaml', 'channels: {telegram: {port: 1}, inject: [' + names + ']}\n')
  inject('main, ghost')
  assert.match(doctor(1), /channels\.inject: 'ghost' has no matching pane/)
  inject('main')
  assert.match(doctor(0), /channels\.inject: main/)
  online(false)
  assert.match(doctor(1), /NO channel connection from: main/)
})

test('doctor checks each scheduled mate on a KB-free installation and skips legacy fallback', t => {
  const { put, doctor } = doctorFixture(t)
  const job = (name, mate) => '  - name: ' + name + '\n    kind: inject-prompt\n    schedule: "daily 07:00"\n' +
    '    command: "private-canary"\n    mate: ' + mate + '\n'
  const active = 'jobs:\n' + job('brief', 'main')
  put('config/cron.yaml', active + job('second', 'ghost') + '    enabled: false\n')
  assert.match(doctor(0), /cron\.brief\.mate: main/)
  put('config/cron.yaml', active + job('second', 'ghost'))
  const output = doctor(1)
  assert.match(output, /cron\.second\.mate: 'ghost' has no matching pane/)
  assert.doesNotMatch(output, /private-canary|config-cli not found/)
})

test('doctor keeps capture independent of inject and reports unreadable schedules', t => {
  const { root, put, doctor, configCli, env } = doctorFixture(t)
  assert.match(doctor(0), /cron mates: skipped/)
  put('config/cron.yaml', 'jobs:\n  - name: invalid\n    command: private-canary\n')
  const output = doctor(1)
  assert.match(output, /could not determine.*inject-prompt/)
  assert.doesNotMatch(output, /private-canary|cron mates: skipped/)
  put('config/cron.yaml', 'jobs: []\n')
  rmSync(join(root, 'config/kb-disabled'))
  configCli()
  assert.match(doctor(1), /kb\.capture\.mates not configured/)
  env.TEST_CAPTURE = 'main'
  env['TEST_CAPTURE-POLICY'] = 'channels.capture:none'
  assert.match(doctor(0), /channels\.capture: main/)
  env['TEST_CAPTURE-POLICY'] = 'kb.capture.mates:duplicate'
  assert.match(doctor(0), /channels\.capture duplicates kb\.capture\.mates/)
  env['TEST_CAPTURE-POLICY'] = 'kb.capture.mates:conflict'
  assert.match(doctor(1), /channels\.capture conflicts with kb\.capture\.mates/)
})

test('linked WhatsApp diagnostics distinguish self-chat from dedicated without echoing private fields', t => {
  const { put, call } = fixture(t, 'whatsapp')
  put('config/kb-disabled', '')
  runningMain(put)
  const body = {
    ok: true, transport: 'baileys', self_chat: true, connection: 'connected', inbound_health: 'healthy',
    channels_online: { main: 1 }, channel_alive: { main: true },
    self_inbound: { notify: 3, accepted: 1, echo_ignored: 1, identity_rejected: 1, extra: 'private-canary' },
    files_accepted_total: 2, files_rejected_total: 1, files_unknown_total: 0,
    last_delivery_timing: { ack_ms: 14, first_text_ms: null, queue_ms: 21, runtime_ms: 'private-canary', delivery_ms: 9 },
    last_intake_timing: { queue_ms: 4, ready_ms: 6, media_ms: -5, extra: 'private-canary' },
    pending_messages: 0, delivery_failures_total: 0, private: 'private-canary'
  }
  const serve = () => put('bin/curl', "#!/bin/sh\necho '" + JSON.stringify(body) + "'\n")
  serve()
  const json = call('channel', 'status', '--json')
  assert.deepEqual(JSON.parse(json.stdout), body)
  for (const args of [['channel', 'status'], ['status'], ['doctor']]) {
    const r = call(...args)
    assert.match(r.stdout, /baileys self-chat connection=connected pending=0 delivery_failures=0/)
    assert.match(r.stdout, /notify=3 accepted=1 identity_rejected=1 echo_ignored=1/)
    if (args[0]==='channel') {
      assert.match(r.stdout, /originals: files_accepted_total=2 files_rejected_total=1 files_unknown_total=0/)
      assert.match(r.stdout, /last_intake_timing: queue_ms=4 ready_ms=6\n/)
      assert.match(r.stdout, /last_delivery_timing: ack_ms=14 queue_ms=21 delivery_ms=9\n/)
    }
    assert.doesNotMatch(r.stdout + r.stderr, /private-canary|last poll/)
  }
  Object.assign(body, { self_chat: false, connection: 'pairing_required', ok: false, inbound_health: 'degraded' })
  serve()
  const blocked = call('channel', 'status')
  assert.equal(blocked.status, 1)
  assert.match(blocked.stdout, /dedicated connection=pairing_required/)
  assert.match(blocked.stdout, /ka channel login/)
  assert.doesNotMatch(blocked.stdout, /self_inbound|Message Yourself/)
  Object.assign(body, { connection: 'private-canary', pending_messages: 'private-canary', inbound_health: 'private-canary' })
  serve()
  const invalid = call('channel', 'status')
  assert.match(invalid.stdout, /connection=unknown pending=\?/)
  assert.match(invalid.stdout, /inbound unverified · event-driven/)
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /private-canary/)
})

for (const kind of ['telegram', 'lark', 'whatsapp']) test(kind + ' single main alias, no KB, inbound failures, private hook and JSON output', t => {
  const { put, call } = fixture(t, kind)
  put('config/kb-disabled', '')
  put('settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: 'echo private-canary' }] }] } }))
  runningMain(put)
  for (const health of ['healthy', 'stale', 'starting']) {
    const body = { ok: true, inbound_health: health, channels_online: { main: 1 }, channel_alive: { main: true } }
    if (kind === 'lark') Object.assign(body,{
      lark_groups_checked: 1, lark_groups_total: 2, lark_last_card_start:'fallback',
      lark_last_file:'private-canary', lark_poll_issues:['authentication','storage','private-canary'],
    })
    put('bin/curl', "#!/bin/sh\necho '" + JSON.stringify(body) + "'\n")
    const channel = call('channel', 'status', '--json')
    assert.deepEqual(JSON.parse(channel.stdout), body)
    const status = call('status')
    for (const r of [channel, status]) assert.equal(r.status, Number(health !== 'healthy'), r.stderr + r.stdout)
    assert.match(status.stdout, /overall:/)
    assert.match(status.stdout, /defaults: 1 configured/)
    assert.match(status.stdout, /kb: disabled/)
    assert.match(status.stdout, new RegExp('inbound ' + health))
    const doctor = call('doctor')
    assert.match(doctor.stdout, new RegExp('inbound ' + health))
    if (kind==='lark') for (const output of [doctor, status, call('channel','status')]) {
      assert.match(output.stdout,/Lark: user polls=1\/2 last_card_start=fallback last_file=unknown/)
      assert.match(output.stdout,/authentication: check user login/)
      assert.match(output.stdout,/storage: check Lark state directory permissions and free space/)
      assert.doesNotMatch(output.stdout,/private-canary/)
    }
    assert.doesNotMatch(doctor.stdout, /private-canary|not running: first|ensures the daemon/)
  }
})
