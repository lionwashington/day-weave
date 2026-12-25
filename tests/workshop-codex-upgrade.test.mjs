import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, chmodSync, symlinkSync, existsSync} from 'node:fs'
import {execFile, spawnSync} from 'node:child_process'
import {promisify} from 'node:util'
import {createServer,request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {compareVersions, parseUpdatePrompt, upgradeOnRestart} from '../workshop/ops/runtimes/codex/upgrade-on-restart.mjs'
const repo = fileURLToPath(new URL('..', import.meta.url))
const prompt = '✨ Update available! 1.2.3 → 1.2.4\n› 1. Update now (runs `synthetic updater`)\n  2. Skip\n  3. Skip until next version'

test('update detection requires an exact modal, versions, three choices and selected Update now', () => {
  assert.deepEqual(parseUpdatePrompt(prompt), {from: '1.2.3', to: '1.2.4', selected: true, selectedIndex: 1})
  assert.equal(parseUpdatePrompt(prompt.replace('→', '->')).to, '1.2.4')
  assert.equal(parseUpdatePrompt(prompt.replace('› 1.', '  1.').replace('  2.', '› 2.')).selected, false)
  assert.deepEqual(parseUpdatePrompt(prompt.split('\n').map(s => `│ ${s} │`).join('\n')), parseUpdatePrompt(prompt))
  for (const text of ['Update available! 1.2.3 → 1.2.4\nAsk Codex',
    'We discussed "' + prompt.replaceAll('\n', ' ') + '"\nAsk Codex',
    prompt.replace('1.2.4', '1.2.2'), prompt + '\nUpdate available! 1.2.3 → 1.2.5',
    prompt.replace('3. Skip until next version', '3. Some other action'),
    prompt.replace('`synthetic updater`', 'missing command'),
  ]) assert.equal(parseUpdatePrompt(text), null, text)
})
test('update versions use semantic ordering, including prereleases', () => {
  for (const [a, b, expected] of [['1.2.3', '1.2.3', 0], ['1.2.10', '1.2.9', 1], ['1.2.3-beta.2', '1.2.3-beta.11', -1],
    ['1.2.3', '1.2.3-beta.2', 1], ['1.2.3-alpha', '1.2.3-beta', -1], ['1.2.3-beta', '1.2.3-beta.1', -1],
    ['1.2.3-alpha-branch.2', '1.2.3-alpha-branch.11', -1], ['1.2.3-alpha-one', '1.2.3-alpha-two', -1]]) {
    assert.equal(compareVersions(a, b), expected)
  }
  assert.throws(() => compareVersions('invalid', '1.2.3'))
})

test('one-shot updater rechecks selection; already-installed and symlink CLI paths never reinstall', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ka-update-guard-'))
  try {
    const tmux = join(root, 'tmux'), codex = join(root, 'codex'), counter = join(root, 'counter'), keys = join(root, 'keys')
    const screen = join(root, 'screen'); writeFileSync(screen, prompt)
    writeFileSync(tmux, `#!${process.execPath}\nconst fs=require('fs'),a=process.argv.slice(2);if(a[0]==='display-message')console.log('0');else if(a[0]==='capture-pane'){let n=fs.existsSync(${JSON.stringify(counter)})?Number(fs.readFileSync(${JSON.stringify(counter)})):0;fs.writeFileSync(${JSON.stringify(counter)},String(n+1));const s=fs.readFileSync(${JSON.stringify(screen)},'utf8');console.log(n>0?s.replace('› 1.','  1.').replace('  2.','› 2.'):s)}else fs.writeFileSync(${JSON.stringify(keys)},'sent');\n`, {mode: 0o755})
    writeFileSync(codex, '#!/bin/sh\necho codex-cli 1.2.3\n', {mode: 0o755})
    await assert.rejects(upgradeOnRestart({pane: '%9', tmux, codex, timeoutSeconds: 8}), /upgrade_dialog_changed/)
    assert.equal(existsSync(keys), false)
    rmSync(counter); writeFileSync(codex, '#!/bin/sh\necho codex-cli 1.2.4\n', {mode: 0o755})
    const installed = await upgradeOnRestart({pane: '%9', tmux, codex, timeoutSeconds: 8})
    assert.deepEqual(installed, {ok: true, status: 'already_installed', version: '1.2.4'})
    assert.equal(existsSync(keys), false)
    rmSync(counter)
    const discovery = join(root, 'discovery.mjs')
    symlinkSync(join(repo, 'workshop/ops/runtimes/codex/upgrade-on-restart.mjs'), discovery)
    const cli = spawnSync(process.execPath, [discovery, '%9', '8'], {env: {PATH: root + ':' + process.env.PATH, TMUX_BIN: tmux}, encoding: 'utf8', timeout: 10000})
    assert.equal(cli.status, 0, cli.stderr); assert.deepEqual(JSON.parse(cli.stdout), installed)
    assert.equal(existsSync(keys), false)
    await assert.rejects(upgradeOnRestart({pane: '-a', tmux, codex}), /invalid_upgrade_arguments/)
  } finally {rmSync(root, {recursive: true, force: true})}
})

const tmux = spawnSync('which', ['tmux'], {encoding: 'utf8'}).stdout.trim()
function fixture(scenario, fresh = false, port = 1) {
  const root = mkdtempSync(join(tmpdir(), 'ka-upgrade-e2e-')), runtime = join(root, 'runtime')
  mkdirSync(join(root, 'bin')); mkdirSync(join(root, 'home')); mkdirSync(join(root, 'work'))
  const env = {PATH: join(root, 'bin') + ':' + process.env.PATH, HOME: join(root, 'home'), CODEX_HOME: join(root, 'codex'),
    SHELL: '/bin/bash', TERM: 'xterm-256color', LANG: 'C.UTF-8', TMUX: '',
    KA_HOME: runtime, KA_STATE_DIR: join(runtime, 'state'), KA_CONFIG_DIR: join(runtime, 'config'),
    KA_CONFIG: join(runtime, 'config/config.yaml'), OPS_CONFIG: join(runtime, 'config/workshop.yaml'),
    KA_CHANNEL_KIND: 'telegram', KA_CHANNEL_PORT: String(port), KA_WORKSHOP_START_TIMEOUT: '20',
    KA_CODEX_UPGRADE_TIMEOUT: scenario === 'timeout' ? '5' : '20',
    UPGRADE_FIXTURE_ROOT: root, UPGRADE_FIXTURE_SCENARIO: scenario,
    KA_CODEX_THREAD_SELECTOR: join(root, 'selector.mjs'),
  }
  const installed = spawnSync('bash', [join(repo, 'install.sh'), '--only', 'ka'], {env, encoding: 'utf8', timeout: 20000})
  assert.equal(installed.status, 0, installed.stderr)
  const config = `session: isolated\nruntime: codex\nmates:\n  - name: test-mate\n    main: true\n    cwd: ${join(root, 'work')}\n    args:\n      - --model\n      - synthetic-model\n      - -c\n      - model_reasoning_effort=medium\n`
  writeFileSync(env.OPS_CONFIG, config)
  writeFileSync(env.KA_CONFIG, 'channel_kind: telegram\nchannels:\n  telegram:\n    port: '+port+'\n')
  for (const release of ['release-old.mjs', 'release-new.mjs']) {
    copyFileSync(join(repo, 'tests/fixtures/codex-upgrade.mjs'), join(root, release)); chmodSync(join(root, release), 0o755)
  }
  let initial = join(root,'release-old.mjs')
  if (scenario==='auto') {
    const dir = join(root,'packages/standalone/releases/release-old/bin')
    mkdirSync(dir,{recursive:true})
    copyFileSync(initial,join(dir,'codex'))
    initial = join(dir,'codex')
  }
  symlinkSync(initial, join(root, 'bin/codex'))
  writeFileSync(join(root, 'broken-release'), '#!/bin/sh\nexit 77\n', {mode: 0o755})
  writeFileSync(env.KA_CODEX_THREAD_SELECTOR, `console.log(JSON.stringify({fresh:${fresh}&&process.argv[5]!=='wait',id:'synthetic-thread',path:'synthetic-rollout'}))\n`)
  const socket = `ka-upgrade-${process.pid}-${Date.now()}`
  const realTmux = (...args) => spawnSync(tmux, ['-L', socket, ...args], {env, encoding: 'utf8', timeout: 5000})
  env.TMUX_BIN = join(root, 'tmux')
  writeFileSync(env.TMUX_BIN, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(root, 'tmux-journal')}'\nexec '${tmux}' -L '${socket}' "$@"\n`, {mode: 0o755})
  assert.equal(realTmux('new-session', '-d', '-s', 'isolated', '-x', '130', '-y', '45', 'exec sleep 300').status, 0)
  const sibling = realTmux('display-message', '-p', '-t', 'isolated:0', '#{pane_id}').stdout.trim()
  realTmux('set-option', '-p', '-t', sibling, '@ka_channel', 'sibling')
  const invoke = (verb = 'restart', extraEnv = {}, target = 'test-mate') => spawnSync('bash', [join(runtime, 'shared/bin/ka'), 'workshop', verb, ...(target ? [target] : []), '--skip-daemon'],
    {env: {...env, ...extraEnv}, encoding: 'utf8', timeout: target ? 60000 : 150000})
  const journal = () => existsSync(join(root, 'journal.jsonl')) ? readFileSync(join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : []
  return {root, env, runtime, config, realTmux, sibling, invoke, journal,
    close() {
      spawnSync('python3', [join(runtime, 'workshop/ops/runtimes/codex/stop-runtime.py'), runtime, 'main', 'test-mate', '1'], {env, timeout: 10000, stdio: 'ignore'})
      realTmux('kill-server'); rmSync(root, {recursive: true, force: true})
    }}
}


// Installed Workshop, real ACP host, SDK, Unix socket and tmux. Only the
// vendor executable, release responses and Channel transport are synthetic.
function installPeer(f) {
  const launch=join(f.env.KA_CONFIG_DIR,'antigravity-launch/.default')
  mkdirSync(join(launch,'profile/.gemini/antigravity-cli'),{recursive:true,mode:0o700})
  writeFileSync(join(launch,'profile/.gemini/antigravity-cli/settings.json'),'{"useG1Credits":false}')
  writeFileSync(join(launch,'profile/.plan-attested'),'{"class":"Pro","source":"official CLI statusLine.plan_tier"}')
  const sdk='workshop/ops/runtimes/antigravity/node_modules'
  symlinkSync(join(repo,sdk),join(f.runtime,sdk),'dir')
  const bin=join(f.root,'bin/agy')
  const peer=join(repo,'labs/antigravity-acp/test/fake-acp.mjs')
  writeFileSync(bin,[
    '#!/bin/sh','set -eu','dir="'+f.root+'"','v=$(cat "$dir/installed-version")',
    'case "$1" in','--version) echo "Antigravity CLI v$v" ;;',
    'update) echo update >> "$dir/updates"; echo 2.1.0 > "$dir/installed-version" ;;',
    'acp) if test -f "$dir/refuse-peer" && test "$v" = 2.1.0; then exit 3; fi; exec "'+process.execPath+'" "'+peer+'" workbench "$v" ;;','*) exit 1 ;;','esac',
  ].join('\n')+'\n',{mode:0o700})
  writeFileSync(join(f.root,'installed-version'),'2.0.9')
  symlinkSync(bin,join(launch,'peer'))
  writeFileSync(join(f.env.KA_CONFIG_DIR,'antigravity-auto-update'),'')
}

function peerRequest(f,route='/status',generation='') {
  return new Promise((ok,fail)=>{
    const r=request({socketPath:join(f.env.KA_STATE_DIR,'antigravity/third.sock'),path:route,
      method:generation?'POST':'GET',headers:{'x-workshop-generation':generation}},res=>{
      let body='';res.on('data',data=>body+=data)
      res.on('end',()=>res.statusCode===200?ok(JSON.parse(body)):fail(Error('peer refused')))
    })
    r.on('error',fail);r.end()
  })
}

for (const scenario of ['mixed serial rollout','release failure','ACP restart failure','lost hold receipt',
  'verification outage','recreated pane outage','changed hold after outage','preflight disconnect','preflight outage']) {
  const failRelease=scenario==='release failure'
  const outage=scenario.endsWith('outage')
  const preflight=scenario.startsWith('preflight')
  test('isolated cron + installed Workshop: '+scenario, {skip:!tmux}, async t => {
    const registrations = new Map(), held = new Set(), events = []
    const owners = new Map()
    let statusDrops = 0, statusReads = 0, verificationConnection
    let busy = true, reject = failRelease, lost = false, drainingMain = false
    const server = createServer(async (req,res) => {
      let text = ''
      for await (const chunk of req) text += chunk
      const body = JSON.parse(text || '{}')
      const reply = result => res.end(JSON.stringify({ok:true,result}))
      const refuse = error => res.writeHead(409).end(JSON.stringify({ok:false,error}))
      if (req.url === '/api/status') return res.end(JSON.stringify({ok:true,
        runtime_targets:Array.from(new Set([...registrations.keys(),...held]),name=>({
          name,runtime:'codex',alive:true,holding:held.has(name),native_registered:registrations.has(name),
        }))}))
      if (req.url === '/api/runtimes/codex') {
        registrations.set(body.name,body)
        events.push('registered:'+body.name)
        return reply({})
      }
      const name = req.url.split('/')[4]
      if (req.url==='/api/runtimes/antigravity/third') {
        if (req.method==='POST' && !registrations.has(name)) {
          registrations.set(name,await peerRequest(f))
          events.push('registered:'+name)
        }
        return reply({})
      }
      const registration = registrations.get(name)
      if (req.method === 'DELETE') {
        // TERM, EXIT and verified stop may all unregister the same generation.
        if (registration) events.push((held.has(name)?'stop:':'unguarded_stop:')+name)
        registrations.delete(name)
        return reply({})
      }
      if (req.url.endsWith('/session-switch')) {
        const agy=name==='third'
        const state = {held:held.has(name),alive:!!registration,runtime:agy?'antigravity':'codex',
          threadId:agy?registration.id:registration?.thread_id,cwd:registration?.cwd,model:registration?.model}
        if (body.action === 'status') {
          if (lost) { lost=false; return res.destroy() }
          if (name==='main' && held.has(name) && registration && events.includes('stop:main')) {
            verificationConnection=req.headers.connection
            statusReads++
            const limit = outage ? 3 : (preflight || scenario==='mixed serial rollout') ? 1 : 0
            if ((!preflight || statusReads>1) && statusDrops<limit) { statusDrops++; return res.destroy() }
          }
          return reply({...state,upgradeProtocol:1,owned:held.has(name)&&owners.get(name)===body.hold_id,draining:drainingMain&&name==='main'})
        }
        if (!body.hold_id || (body.action==='release' && body.hold_id!==owners.get(name))) return refuse('owner')
        if (body.thread_id!==state.threadId || body.cwd!==state.cwd) return refuse('identity')
        if (body.action==='begin' && busy) return refuse('mate is not idle')
        if (body.action==='release' && reject) return refuse('synthetic-private')
        if (agy) {
          if (body.next_runtime!=='antigravity') return refuse('runtime')
          await peerRequest(f,body.action==='begin'?'/freeze':'/unfreeze',registration.generation)
        }
        events.push(body.action+':'+name)
        if (body.action==='begin') {
          held.add(name);owners.set(name,body.hold_id)
          if (scenario==='lost hold receipt' && name==='main') {lost=true;return res.destroy()}
          if (scenario==='mixed serial rollout' && name==='third') {
            // Only finish the long turn after the next mate starts upgrading.
            drainingMain=false;held.delete('main');events.push('drained:main')
            return res.destroy()
          }
        } else {
          if (scenario==='mixed serial rollout' && name==='main') {
            drainingMain=true;events.push('handoff:main')
            return res.destroy()
          }
          held.delete(name);events.push('drained:'+name)
        }
        return reply({...state,owned:true,released:body.action==='release'})
      }
      res.writeHead(400).end()
    })
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
    t.after(()=>server.close())
    const f = fixture('auto',false,server.address().port)
    t.after(()=>f.close())
    const run = async (...args) => (await promisify(execFile)('bash',args,{env:f.env,timeout:60000})).stdout
    const ka = (...args) => run(join(f.runtime,'shared/bin/ka'),'workshop',...args)
    const cron = name => run(join(f.runtime,'cron/ops/cron-run.sh'),name,'--foreground')
    const mock = join(f.root,'offline.mjs')
    writeFileSync(mock, "const original=globalThis.fetch;globalThis.fetch=(u,o)=>String(u).startsWith('http://127.0.0.1:')?original(u,o):String(u)==='https://api.github.com/repos/openai/codex/releases/latest'?Response.json({tag_name:'rust-v1.2.4',draft:false,prerelease:false}):String(u).includes('/manifests/')?Response.json({version:'2.1.0',sha512:'a'.repeat(128)}):Promise.reject(Error('offline'))")
    f.env.NODE_OPTIONS = '--import='+mock
    writeFileSync(join(f.env.KA_CONFIG_DIR,'cron.yaml'), 'jobs:\n  - name: check-version\n    kind: ka-cli\n    schedule: "every 6h"\n    command: "workshop update-check"\n  - name: update\n    kind: ka-cli\n    schedule: "every 5m"\n    command: "workshop upgrade --execute"\n')
    await cron('check-version')
    assert.equal(f.journal().length,0)
    const worker = () => ka('upgrade','--execute')
    await assert.rejects(worker(),err=>err.stderr.includes('not_enabled'))
    writeFileSync(join(f.env.KA_CONFIG_DIR,'codex-auto-update'),'')
    installPeer(f)
    const agyConfig='  - name: third\n    runtime: antigravity\n    cwd: '+join(f.root,'work')+'\n    args:\n      - --model\n      - gemini-b\n'
    writeFileSync(f.env.OPS_CONFIG,f.config+agyConfig+'  - name: second\n    default: false\n    cwd: '+join(f.root,'work')+'\n  - name: offline\n    default: false\n    cwd: '+join(f.root,'work')+'\n')
    // After the old version exits, selecting by cwd alone would choose a
    // different conversation. Require the original id on every respawn.
    writeFileSync(f.env.KA_CODEX_THREAD_SELECTOR,"import{realpathSync}from'node:fs';const newer=realpathSync(process.env.UPGRADE_FIXTURE_ROOT+'/bin/codex').includes('release-new');console.log(JSON.stringify({id:newer?(process.argv[4]||'wrong-thread'):process.env.KA_CHANNEL+'-thread',path:'synthetic-rollout'}))")
    await ka('start','test-mate','--skip-daemon')
    await ka('start','third','--skip-daemon')
    for (let i=0;i<80&&!registrations.has('third');i++) await new Promise(resolve=>setTimeout(resolve,100))
    const original=await peerRequest(f)
    assert.equal(original.peerVersion,'2.0.9')
    await assert.rejects(peerRequest(f,'/reload-peer',original.generation))
    await ka('start','second','--skip-daemon')
    const wrongOwner = spawnSync('python3',[join(f.runtime,'workshop/ops/runtimes/codex/stop-runtime.py'),
      f.runtime,'main','test-mate',f.env.KA_CHANNEL_PORT,'--expected-pid','0'],{env:f.env,encoding:'utf8'})
    assert.equal(wrongOwner.status,1)
    assert.match(wrongOwner.stderr,/owner changed/)
    f.realTmux('set-option','-p','-t',f.sibling,'@ka_runtime','cc')
    writeFileSync(f.env.OPS_CONFIG,'  - name: sibling\n    default: false\n    runtime: cc\n    cwd: '+join(f.root,'work')+'\n',{flag:'a'})
    const preview = async () => JSON.parse(await ka('codex-upgrade'))
    assert.deepEqual((await preview()).candidates,['test-mate','second'])
    const pause = join(f.env.KA_STATE_DIR,'service-deployment')
    mkdirSync(pause,{recursive:true})
    writeFileSync(join(pause,'pause-mate-second'),'')
    assert.deepEqual((await preview()).candidates,['test-mate'])
    rmSync(join(pause,'pause-mate-second'))
    assert.deepEqual(JSON.parse(await ka('upgrade','--runtime','antigravity')).candidates,['third'])
    assert.deepEqual(events,['registered:main','registered:third','registered:second'])
    assert.deepEqual(JSON.parse(await worker()).deferred,['test-mate','third','second'])
    assert.equal(f.journal().some(r=>r.kind==='install'),false)
    busy=false
    if (outage) {
      const attempts=preflight?4:3
      await assert.rejects(cron('update'),e=>e.stdout.includes('channel_unavailable') && e.stdout.includes('"phase":"verify"') &&
        e.stdout.includes('"attempts":'+attempts) && e.stdout.includes('"retry_scheduled":true') && !e.stdout.includes(owners.get('main')))
      assert.equal(statusReads,attempts)
      assert.ok(!events.includes('release:main'))
      assert.equal(statusDrops,3)
      assert.equal(verificationConnection,'close')
      assert.ok(held.has('main'))
      assert.ok(!events.includes('begin:third'))
      assert.match(f.realTmux('list-panes','-s','-F','#{@ka_channel}:#{pane_input_off}').stdout,/^main:1$/m)
      await assert.rejects(ka('upgrade','--runtime','antigravity','--execute'),e=>e.stderr.includes('recovery_required'))
      if (scenario==='recreated pane outage') {
        // Simulate an explicit restart after the failed verification. Both the
        // pane and PID are new. Timers cannot adopt the replacement.
        const path=join(f.env.KA_STATE_DIR,'workshop-updates','pending.json')
        const pending=JSON.parse(readFileSync(path))
        await ka('stop','test-mate')
        await assert.rejects(ka('upgrade','--recover','--execute'),e=>e.stderr.includes('identity_changed'))
        writeFileSync(f.env.KA_CODEX_THREAD_SELECTOR,"console.log(JSON.stringify({id:'main-thread',path:'synthetic-rollout'}))")
        await ka('start','test-mate','--skip-daemon')
        assert.notEqual(f.realTmux('list-panes','-s','-F','#{@ka_channel}:#{pane_id}').stdout
          .split('\n').find(line=>line.startsWith('main:')), 'main:'+pending.pane.id)
        await assert.rejects(worker(),e=>e.stderr.includes('recovery_required'))
        const recover=()=>ka('upgrade','--runtime','codex','--recover','--execute')
        const owner=owners.get('main'), reg=registrations.get('main')
        owners.set('main','foreign')
        await assert.rejects(recover(),e=>e.stderr.includes('ambiguous_hold'))
        owners.set('main',owner)
        reg.thread_id='unrelated'
        await assert.rejects(recover(),e=>e.stderr.includes('identity_changed'))
        reg.thread_id=pending.pane.threadId
        assert.ok(held.has('main') && existsSync(path) && !events.includes('release:main'))
        assert.deepEqual(JSON.parse(await recover()),{recovered:true})
        assert.equal(events.filter(x=>x==='release:main').length,1)
        assert.ok(!held.has('main') && !existsSync(path) && !events.includes('begin:third'))
        assert.match(f.realTmux('list-panes','-s','-F','#{@ka_channel}:#{pane_input_off}').stdout,/^main:0$/m)
        return
      }
      if (scenario==='changed hold after outage') {
        owners.set('main','not-our-operation')
        await assert.rejects(cron('update'),e=>e.stdout.includes('ambiguous_hold') && e.stdout.includes('"retry_scheduled":false'))
        await assert.rejects(worker(),e=>e.stderr.includes('recovery_required'))
        assert.equal(held.size,1)
        assert.ok(!events.includes('release:main') && !events.includes('begin:third'))
        assert.match(f.realTmux('list-panes','-s','-F','#{@ka_channel}:#{pane_input_off}').stdout,/^main:1$/m)
        return
      }
      await cron('update')
      assert.equal(held.size,0)
      assert.ok(!events.includes('begin:third'))
      assert.match(f.realTmux('list-panes','-s','-F','#{@ka_channel}:#{pane_input_off}').stdout,/^main:0$/m)
    }
    if (scenario==='lost hold receipt') {
      await assert.rejects(worker(),e=>e.stderr.includes('recovery_required'))
      assert.ok(held.has('main'))
      const input = () => f.realTmux('list-panes','-s','-F','#{@ka_channel}:#{pane_input_off}').stdout
      assert.match(input(),/^main:1$/m)
      await ka('upgrade','--recover','--execute')
      assert.match(input(),/^main:0$/m)
      assert.equal(held.size,0)
      assert.equal(f.journal().some(r=>r.kind==='install'),false)
      assert.equal(events.includes('begin:third'),false)
      return
    }
    if (failRelease) {
      await assert.rejects(cron('update'),e=>e.stdout.includes('channel_refused')&&!e.stdout.includes('synthetic-private'))
      const pending=JSON.parse(readFileSync(join(f.env.KA_STATE_DIR,'workshop-updates','pending.json'),'utf8'))
      assert.equal(pending.phase,'release')
      assert.equal(pending.retry,undefined)
      await assert.rejects(worker(),e=>e.stderr.includes('recovery_required'))
      const count=events.length
      assert.ok(held.has('main'))
      assert.ok(!events.includes('begin:second'))
      await assert.rejects(ka('upgrade','--runtime','antigravity','--execute'),e=>e.stderr.includes('recovery_required'))
      assert.equal((await peerRequest(f)).peerInstance,original.peerInstance)
      assert.equal(events.length,count)
      reject=false
      await ka('codex-upgrade','--recover','--execute')
      assert.equal(held.size,0)
      assert.ok(!events.includes('begin:second'))
    }
    if (scenario==='ACP restart failure') {
      const refusal=join(f.root,'refuse-peer')
      writeFileSync(refusal,'')
      await assert.rejects(worker(),e=>e.stderr.includes('peer_refused'))
      const failed=await peerRequest(f)
      assert.equal(failed.frozen,true)
      assert.equal(failed.alive,false)
      assert.equal(failed.id,original.id)
      assert.ok(held.has('third'))
      assert.ok(!events.includes('begin:second'))
      await assert.rejects(ka('codex-upgrade','--execute'),e=>e.stderr.includes('recovery_required'))
      rmSync(refusal)
      await new Promise(resolve=>setTimeout(resolve,1100))
      await ka('upgrade','--recover','--execute')
      assert.ok(!events.includes('begin:second'))
      assert.equal((await peerRequest(f)).frozen,false)
    }
    await cron('update')
    await worker()
    if (scenario==='mixed serial rollout' || scenario==='preflight disconnect') assert.equal(statusDrops,1)
    assert.deepEqual(events,['registered:main','registered:third','registered:second',
      'begin:main','stop:main','registered:main','release:main',
      ...(scenario==='mixed serial rollout' ? ['handoff:main','begin:third','drained:main'] : ['drained:main','begin:third']),
      'release:third','drained:third',
      'begin:second','stop:second','registered:second','release:second','drained:second'])
    const next=await peerRequest(f)
    for(const key of ['pid','generation','id','model','cwd']) assert.equal(next[key],original[key])
    assert.notEqual(next.peerInstance,original.peerInstance)
    assert.equal(next.peerVersion,'2.1.0')
    assert.equal(next.frozen,false)
    assert.equal(readFileSync(join(f.root,'updates'),'utf8'),'update\n')
    for (const kind of ['server','tui']) {
      const rows=f.journal().filter(r=>r.kind===kind)
      assert.deepEqual(rows.map(r=>r.version),['1.2.3','1.2.3','1.2.4','1.2.4'])
      assert.ok(rows.every(r=>r.args.includes('check_for_update_on_startup=false')))
      for (const old of rows.slice(0,2)) assert.throws(()=>process.kill(old.pid,0),{code:'ESRCH'})
    }
    assert.equal(f.journal().filter(r=>r.kind==='install').length,1)
    assert.equal(f.journal().some(r=>r.kind==='keys'),false)
    for (const name of ['main','second']) assert.equal(registrations.get(name).thread_id,name+'-thread')
    assert.equal(held.size,0)
    assert.equal(f.realTmux('display-message','-p','-t',f.sibling,'#{pane_dead}').stdout.trim(),'0')
    assert.doesNotMatch(f.realTmux('list-panes','-a','-F','#{pane_input_off}').stdout,/1/)
  })
}

for (const [scenario, fresh] of [['success', false], ['success-exit', true], ['skip-selected', false], ['last-selected', false]]) {
  test(`real tmux + installed runtime: ${scenario}; verified full restart, same pane/cwd/model/thread, sibling untouched`, {skip: !tmux}, () => {
    const f = fixture(scenario, fresh)
    try {
      const r = f.invoke(); assert.equal(r.error, undefined); assert.equal(r.status, 0, r.stdout + r.stderr)
      const journal = f.journal(), servers = journal.filter(j => j.kind === 'server'), tuis = journal.filter(j => j.kind === 'tui')
      assert.ok(journal.every(j => !j.upgradePermissionLeaked))
      assert.deepEqual(servers.map(j => j.version), ['1.2.3', '1.2.4'])
      assert.deepEqual(tuis.map(j => j.version), ['1.2.3', '1.2.4'])
      const keys = journal.filter(j => j.kind === 'keys')
      // PTY reads can split/coalesce input. Assert the complete key stream,
      // not the number of Node data events carrying one/two Up keys.
      const upCount = scenario === 'last-selected' ? 2 : scenario === 'skip-selected' ? 1 : 0
      assert.match(keys.map(k => k.keys).join(''), new RegExp(`^(?:\\x1b\\[A){${upCount}}[\\r\\n]+$`))
      assert.equal(tuis[1].cwd, join(f.root, 'work'))
      assert.ok(tuis[1].args.includes('synthetic-model')); assert.ok(tuis[1].args.includes('model_reasoning_effort=medium'))
      assert.equal(tuis[1].args.includes('resume'), !fresh)
      assert.equal(readFileSync(join(f.runtime, 'state/codex-app-servers/main.thread'), 'utf8').trim(), 'synthetic-thread')
      for (const old of [servers[0], tuis[0]]) assert.throws(() => process.kill(old.pid, 0), {code: 'ESRCH'})
      assert.equal(f.realTmux('display-message', '-p', '-t', f.sibling, '#{pane_dead}').stdout.trim(), '0')
      assert.equal(readFileSync(f.env.OPS_CONFIG, 'utf8'), f.config)
      const calls = readFileSync(join(f.root, 'tmux-journal'), 'utf8')
      assert.equal(calls.split('\n').filter(s => s.startsWith('respawn-pane')).length, 1)
      assert.match(r.stdout + r.stderr, /start: launched/)
    } finally {f.close()}
  })
}

for (const [scenario, reason, restarted] of [
  ['update-error', 'codex_update_failed', false], ['timeout', 'codex_update_timeout_installer_left_untouched', false],
  ['no-version-change', 'upgrade_version_not_advanced', false], ['broken-install', 'installed_codex_version_failed', false],
  ['selection-refuses', 'upgrade_selection_failed', false], ['repeated-prompt', 'did not become ready', true],
  ['stale-success', 'ambiguous_upgrade_completion', false],
]) test(`real tmux upgrade fails safely: ${scenario}`, {skip: !tmux}, () => {
  const f = fixture(scenario)
  try {
    const r = f.invoke(); assert.equal(r.error, undefined); assert.notEqual(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout + r.stderr, new RegExp(reason)); assert.doesNotMatch(r.stdout, /start: launched/)
    assert.doesNotMatch(r.stdout + r.stderr, /synthetic-private/)
    const journal = f.journal()
    assert.equal(journal.filter(j => j.kind === 'server').length, restarted ? 2 : 1)
    assert.equal(journal.filter(j => j.kind === 'keys').length, scenario === 'stale-success' ? 0 : 1)
    if (scenario === 'selection-refuses') assert.equal(journal.some(j => j.kind === 'keys' && /[\r\n]/.test(j.keys)), false)
    if (!restarted) for (const old of journal.filter(j => ['server', 'tui'].includes(j.kind))) assert.doesNotThrow(() => process.kill(old.pid, 0))
    assert.equal(f.realTmux('display-message', '-p', '-t', f.sibling, '#{pane_dead}').stdout.trim(), '0')
    assert.equal(readFileSync(f.env.OPS_CONFIG, 'utf8'), f.config)
  } finally {f.close()}
})

test('ordinary start never selects an update, and an existing pane is not upgraded even with restart context', {skip: !tmux}, () => {
  const f = fixture('success')
  try {
    const r = f.invoke('start'); assert.notEqual(r.status, 0)
    const again = f.invoke('start', {KA_CODEX_UPGRADE_ON_RESTART: '1'}); assert.notEqual(again.status, 0)
    assert.equal(f.journal().filter(j => j.kind === 'keys').length, 0)
    assert.equal(f.journal().filter(j => j.kind === 'server').length, 1)
  } finally {f.close()}
})

test('whole-workshop restart upgrades once and reloads both old pinned mates without reinstalling', {skip: !tmux}, () => {
  const f = fixture('success')
  try {
    const secondCwd = join(f.root, 'second-work'); mkdirSync(secondCwd)
    const config = f.config + `  - name: second-mate\n    cwd: ${secondCwd}\n`
    writeFileSync(f.env.OPS_CONFIG, config)
    const r = f.invoke('restart', {}, ''); assert.equal(r.error, undefined); assert.equal(r.status, 0, r.stdout + r.stderr)
    const journal = f.journal(), servers = journal.filter(j => j.kind === 'server')
    assert.ok(journal.every(j => !j.upgradePermissionLeaked))
    assert.equal(journal.filter(j => j.kind === 'keys').length, 1)
    for (const cwd of [join(f.root, 'work'), secondCwd]) {
      assert.deepEqual(servers.filter(j => j.cwd === cwd).map(j => j.version), ['1.2.3', '1.2.4'])
    }
    assert.equal(readFileSync(f.env.OPS_CONFIG, 'utf8'), config)
    const calls = readFileSync(join(f.root, 'tmux-journal'), 'utf8')
    assert.equal(calls.split('\n').filter(s => s.startsWith('respawn-pane')).length, 2)
  } finally {
    spawnSync('python3', [join(f.runtime, 'workshop/ops/runtimes/codex/stop-runtime.py'), f.runtime, 'second-mate', 'second-mate', '1'], {env: f.env, timeout: 10000, stdio: 'ignore'})
    f.close()
  }
})
