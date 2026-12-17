import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {checkRelease, runUpgrade, VerificationUnavailable, verifyChannel} from '../workshop/ops/runtimes/auto-update.mjs'
import {adapter as codexAdapter, latest as codexLatest} from '../workshop/ops/runtimes/codex/update.mjs'
import {adapter as agyAdapter, latest as agyLatest} from '../workshop/ops/runtimes/antigravity/update.mjs'

test('scoped Inbox accepts only the shipped mate wrapper, correct profile and effective shared launcher', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'agy-overlay-')))
  const runtimes = fileURLToPath(new URL('../workshop/ops/runtimes/',import.meta.url))
  const base = join(dir,'antigravity-launch'), own = join(base,'demo')
  const versioned = join(dir,'launch-v1')
  mkdirSync(versioned); symlinkSync(versioned,base)
  const peer = join(own,'peer'), shared = join(versioned,'.default/peer')
  const wrapper = readFileSync(join(runtimes,'antigravity/bin/profile-peer.sh'))
  mkdirSync(own,{recursive:true}); mkdirSync(join(base,'.default')); mkdirSync(join(dir,'antigravity'))
  writeFileSync(peer,wrapper,{mode:0o700}); writeFileSync(join(dir,'agy'),'')
  symlinkSync(join(dir,'agy'),shared)
  const hash = path => createHash('sha256').update(path).digest('hex')
  const status = {name:'demo',generation:'generation',peerInstance:'child',peerVersion:'1.0.0',
    launcherId:hash(shared),profileId:hash(join(own,'profile')),scoped:true,id:'test',cwd:process.cwd(),alive:true}
  const server = createServer((req,res)=>res.end(JSON.stringify(status)))
  t.after(()=>{server.close();rmSync(dir,{recursive:true,force:true})})
  await new Promise(resolve=>server.listen(join(dir,'antigravity/demo.sock'),resolve))
  const host = agyAdapter({env:{KA_CONFIG_DIR:dir,KA_STATE_DIR:dir,KA_RUNTIMES_DIR:runtimes}})
  const discover = () => host.discover({channel:'demo',peer,cwd:process.cwd()})
  assert.equal((await discover()).installation,join(dir,'agy'))
  status.scoped=false
  await assert.rejects(discover(),/host_not_identified/)
  status.scoped=true; status.profileId=hash(join(base,'other/profile'))
  await assert.rejects(discover(),/host_not_identified/)
  status.profileId=hash(join(own,'profile')); status.launcherId=hash(join(base,'other/peer'))
  await assert.rejects(discover(),/host_not_identified/)
  status.launcherId=hash(shared); writeFileSync(peer,'not a supported wrapper')
  await assert.rejects(discover(),/host_not_identified/)
})

function lab(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ka-auto-'))
  t.after(() => rmSync(dir, {force:true, recursive:true}))
  const events = []
  let version = '1.2.9'
  const mates = ['a', 'b'].map(name => ({name, channel:name, version,runtime:'codex',installation:'shared'}))
  const host = {
    version: () => version, list: () => mates,
    install: () => { events.push('install'); version = '1.2.10' },
    source: p => ({...p, threadId:p.name + '-thread'}),
    hold: p => {events.push('hold:' + p.name); return true},
    reload: p => {events.push('reload:' + p.name); mates.find(m => m.name === p.name).version = version},
    verify: p => events.push('verify:' + p.name),
    release: p => events.push('release:' + p.name),
    recover: p => events.push('recover:' + p.name),
  }
  const run = opts => runUpgrade({dir, host, execute:true, ...opts})
  const check = (data = {}) => checkRelease(dir, 'codex', () => codexLatest(async (url, init) => {
    assert.equal(String(url), 'https://api.github.com/repos/openai/codex/releases/latest')
    assert.ok(init.signal)
    return Response.json({tag_name:'rust-v1.2.10', draft:false, prerelease:false, body:'private', ...data})
  }))
  return {dir, events, mates, host, run, check}
}

test('check is independent, bounded, stable only, never caches release text', async t => {
  const {dir, check, events} = lab(t)
  for (const bad of [{draft:true}, {prerelease:true}, {tag_name:'rust-v1.2.10-beta.1'}, {tag_name:'rust-v1.2.10;exit'}])
    await assert.rejects(check(bad))
  assert.equal(existsSync(join(dir,'codex.json')), false)
  await check()
  const file = join(dir, 'codex.json')
  const saved = readFileSync(file, 'utf8')
  assert.equal(JSON.parse(saved).version, '1.2.10')
  assert.doesNotMatch(saved, /private/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  await assert.rejects(checkRelease(dir, 'codex', () => codexLatest(async () => Response.json({}, {status:503}))))
  assert.equal(readFileSync(file, 'utf8'), saved)
  assert.deepEqual(events, [])
})

test('registration and the final hold read share a strict 10s deadline', async () => {
  for (const finalMs of [599,600,2250]) {
    let elapsed=0, guards=0
    const timeouts=[]
    const run=()=>verifyChannel({pid:'123'},{
      now:()=>elapsed, sleep:ms=>{elapsed+=ms},
      status(ms) {
        timeouts.push(ms)
        // Even an implementation that ignores abort cannot return late success.
        elapsed+=timeouts.length===5 ? finalMs : 2100
        return {alive:timeouts.length>=4}
      },
      validate:()=>{}, preflight:()=>{guards++;elapsed+=250},
    })
    if (finalMs<600) await run()
    else await assert.rejects(run(),e=>e instanceof VerificationUnavailable &&
      e.message==='registration_timeout' && e.attempts===5)
    assert.deepEqual(timeouts,[2500,2500,2500,2500,600])
    assert.equal(guards,1)
  }
})

test('no request or full backoff is started past the registration budget', async () => {
  let elapsed=0
  const sleeps=[]
  await assert.rejects(verifyChannel({pid:'123'},{
    now:()=>elapsed, sleep:ms=>{sleeps.push(ms);elapsed+=ms},
    status:()=>{elapsed+=9990;throw Error('channel_unavailable')},
    validate:()=>assert.fail('no response'),
  }),e=>e.message==='registration_timeout' && e.attempts===1)
  assert.deepEqual(sleeps,[10])
  assert.equal(elapsed,10000)
  elapsed=0
  await assert.rejects(verifyChannel({pid:'123'},{
    now:()=>elapsed, status:()=>({alive:true}), validate:()=>{},
    preflight:()=>{elapsed=10000},
  }),e=>e.message==='registration_timeout' && e.attempts===1)
})

test('preflight shares failure budget and rechecks the replacement before every retry', async () => {
  const calls=[]
  const live={pid:'123',peerInstance:'replacement'}
  await assert.rejects(verifyChannel(live,{
    sleep:()=>{}, validate:()=>{},preflight:()=>calls.push('local'),
    status() {
      calls.push('status')
      if (calls.length===2) return {alive:true}
      throw Error('channel_unavailable')
    },
  }),e=>e instanceof VerificationUnavailable && e.message==='channel_unavailable' &&
    e.attempts===4 && e.replacement.peerInstance===live.peerInstance)
  assert.deepEqual(calls,['status','status','local','status','local','status'])
})

test('readiness errors are distinct, sanitized and never issue a Channel retry', () => {
  for (const [status,code] of [[1,'readiness_timeout'],[3,'readiness_failed'],[4,'update_prompt']]) {
    const probe = codexAdapter({env:{KA_STATE_DIR:'state',KA_WORKSHOP_DIR:'workshop'},run(){
      throw Object.assign(Error('synthetic-private'),{status})
    }})
    assert.throws(()=>probe.wait({id:'%1',name:'a'},'1.2.10'),
      error=>error.message===code && !(error instanceof VerificationUnavailable))
  }
})

test('preview never acts; worker installs once and drains each mate before the next', async t => {
  const {check, run, events} = lab(t)
  await check()
  assert.equal((await run({execute:false})).plans[0].target, '1.2.10')
  assert.deepEqual(events, [])
  await run()
  assert.deepEqual(events, ['hold:a','install','reload:a','verify:a','release:a','hold:b','reload:b','verify:b','release:b'])
  events.length = 0
  await run()
  assert.deepEqual(events, [])
})

test('absent, expired, future or older receipt cannot cause an install; detect local drift', async t => {
  const {run, events, host, check} = lab(t)
  await run()
  await check()
  await run({now:Date.now()+86400000})
  await run({now:0})
  await check({tag_name:'rust-v1.2.8'})
  await run()
  assert.deepEqual(events, [])
  host.version = () => '1.2.11'
  await run()
  assert.equal(events.includes('install'), false)
  assert.deepEqual(events.filter(e=>e.startsWith('reload')), ['reload:a','reload:b'])
})

test('busy is deferred, not a failure, including when every mate is busy', async t => {
  const {check, run, events, host} = lab(t)
  await check()
  host.hold = () => false
  assert.equal((await run()).deferred.length, 2)
  assert.deepEqual(events, [])
  host.hold = p => p.name === 'b'
  assert.deepEqual((await run()).deferred, ['a'])
  assert.deepEqual(events, ['install','reload:b','verify:b','release:b'])
  host.hold = () => true
  await run()
  assert.deepEqual(events.slice(-3), ['reload:a','verify:a','release:a'])
})

for (const step of ['install','reload','verify','release']) {
  test(step + ' failure halts this and subsequent executions until explicit recovery', async t => {
    const {host, check, run, events} = lab(t)
    await check()
    host[step] = () => {throw Error('private-error')}
    await assert.rejects(run())
    assert.equal(events.includes('hold:b'), false)
    if (step === 'install') assert.deepEqual(events, ['hold:a','release:a'])
    if (step === 'verify') assert.equal(events.includes('release:a'), false)
    const before = events.slice()
    await check()
    await assert.rejects(run(), /recovery_required/)
    assert.deepEqual(events, before)
    await run({recover:true})
    assert.equal(events.includes('hold:b'), false)
  })
}

for (const outcome of ['available','still offline','identity changed']) {
  test('only one matching tick can recheck the pinned replacement: '+outcome, async t => {
    const {dir, run, check, host, events} = lab(t)
    await check()
    const source = host.source
    host.source = p=>({...source(p),holdId:'operation'})
    host.verify = (p,target,{retry})=>{
      assert.equal(target,'1.2.10')
      events.push('verify:'+p.name)
      if (!retry || outcome==='still offline') throw new VerificationUnavailable('registration_timeout',{pid:'123'},40)
      assert.deepEqual(retry,{pid:'123'})
      if (outcome==='identity changed') throw Error('identity_changed')
    }
    await assert.rejects(run(),e=>e.phase==='verify' && e.attempts===40 && e.retryScheduled)
    const path=join(dir,'pending.json')
    const receipt=readFileSync(path,'utf8')
    await assert.rejects(run({execute:false}),/recovery_required/)
    await assert.rejects(run({runtime:'antigravity'}),/recovery_required/)
    assert.equal(readFileSync(path,'utf8'),receipt)
    assert.deepEqual(events,['hold:a','install','reload:a','verify:a'])
    if (outcome==='available') {
      assert.deepEqual(await run({runtime:'codex'}),{recovered:true})
      assert.equal(existsSync(path),false)
      assert.deepEqual(events.slice(4),['verify:a','release:a'])
    } else {
      await assert.rejects(run(),outcome==='still offline'?/registration_timeout/:/identity_changed/)
      await assert.rejects(run(),/recovery_required/)
      assert.deepEqual(events.slice(4),['verify:a'])
      await run({recover:true})
      assert.equal(events.at(-1),'recover:a')
    }
  })
}

test('failed manual intervention cancels the unattended recheck', async t => {
  const {run, check, host, events} = lab(t)
  await check()
  host.source = p=>({...p,holdId:'operation'})
  host.verify = ()=>{throw new VerificationUnavailable('channel_unavailable',{pid:'123'},3)}
  await assert.rejects(run(),/channel_unavailable/)
  host.recover = ()=>{throw Error('identity_changed')}
  await assert.rejects(run({recover:true}),/identity_changed/)
  await assert.rejects(run(),/recovery_required/)
  assert.deepEqual(events,['hold:a','install','reload:a'])
})

test('old Channel is refused before any hold without leaving an artificial pending operation', async t => {
  const {host, check, run, events, dir} = lab(t)
  await check()
  const source = host.source
  host.source = () => {throw Error('channel_update_required')}
  await assert.rejects(run(), /channel_update_required/)
  assert.deepEqual(events, [])
  assert.equal(existsSync(join(dir,'pending.json')),false)
  host.source = source
  assert.deepEqual((await run()).completed,['a','b'])
})

test('unchanged version after updater success is not a successful install', async t => {
  const {host, check, run, events} = lab(t)
  host.install = () => {}
  await check()
  await assert.rejects(run(), /version/)
  assert.deepEqual(events, ['hold:a','release:a'])
})

test('concurrent processes cannot install or restart twice', async t => {
  const {host, check, run, events} = lab(t)
  const install = host.install
  host.install = async () => {
    await assert.rejects(run(), /locked/)
    await assert.rejects(run({recover:true}), /locked/)
    install()
  }
  await check()
  await run()
  assert.equal(events.filter(e=>e==='install').length,1)
})

test('corrupt receipt is rejected without action', async t => {
  const {dir, events, run} = lab(t)
  writeFileSync(join(dir,'codex.json'), '{"version":"not-a-version"}')
  await assert.rejects(run())
  assert.deepEqual(events, [])
})

test('downstream failure cannot repeatedly consume an earlier busy candidate on later ticks', async t => {
  const {host,check,run,events} = lab(t)
  await check()
  host.source = p => {if (p.name==='b') throw Error('identity_changed'); return null}
  await assert.rejects(run(),/identity_changed/)
  await assert.rejects(run(),/recovery_required/)
  assert.deepEqual(events,[])
  await run({recover:true})
  assert.deepEqual(events,['recover:b'])
})

test('a stale controller after interruption requires a recovery-only run', async t => {
  const {dir,check,run,events} = lab(t)
  await check()
  writeFileSync(join(dir,'controller.json'),JSON.stringify({pid:2147483647}))
  await assert.rejects(run(),/locked/)
  await run({recover:true})
  assert.deepEqual(events,[])
  await run()
  assert.equal(events.filter(e=>e==='install').length,1)
})

test('unavailable, paused, non-Codex or current entries cannot initiate installation', async t => {
  const {check,run,events,host} = lab(t)
  await check()
  host.list=()=>[]
  await run()
  assert.deepEqual(events,[])
})

test('Antigravity receipt: independent stable version, no artifact or commands', async t => {
  const {dir,check}=lab(t)
  await check()
  const get = tag => checkRelease(dir,'antigravity',()=>agyLatest(async (url,options)=>{
    assert.match(url,/^https:\/\/antigravity-cli-auto-updater-974169037036\.us-central1\.run\.app\/manifests\/(linux|darwin)_(amd64|arm64)(_musl)?\.json$/)
    assert.equal(options.redirect,'error')
    return Response.json({version:tag,url:'private',sha512:'a'.repeat(128)})
  }))
  await get('2.0.1')
  await assert.rejects(get('2.0.2-beta'))
  assert.equal(JSON.parse(readFileSync(join(dir,'codex.json'))).version,'1.2.10')
  const body=JSON.parse(readFileSync(join(dir,'antigravity.json')))
  assert.deepEqual(Object.keys(body).sort(),['checkedAt','version'])
  assert.equal(body.version,'2.0.1')
})

test('mixed runtimes: config order, installation grouping, global lock and failure latch even with filters', async t => {
  const {dir,check,host,mates,run,events}=lab(t)
  const versions = new Map([['shared','1.2.9'],['google','4.1.3'],['other','4.1.3']])
  const google = (name,installation='google') => ({name,runtime:'antigravity',version:'4.1.3',installation})
  mates.splice(1,0,google('c'))
  mates.push(google('d'),google('e','other'))
  await check()
  await checkRelease(dir,'antigravity',async ()=>'4.2.0')
  host.version=p=>versions.get(p.installation)
  host.install=async p=>{
    await assert.rejects(run({runtime:'codex'}),/locked/)
    events.push('install:'+p.installation)
    versions.set(p.installation,p.runtime==='codex'?'1.2.10':'4.2.0')
  }
  host.reload=p=>{mates.find(m=>m.name===p.name).version=host.version(p)}
  const ok=host.verify
  host.verify=p=>{if(p.name==='c') throw Error('wrong_model');ok(p)}
  await assert.rejects(run(),/wrong_model/)
  assert.deepEqual(events,['hold:a','install:shared','verify:a','release:a','hold:c','install:google'])
  await assert.rejects(run({runtime:'codex'}),/recovery_required/)
  await assert.rejects(run({recover:true,runtime:'codex'}),/runtime_mismatch/)
  await run({recover:true})
  host.verify=ok
  assert.deepEqual((await run({runtime:'antigravity'})).completed,['d','e'])
  assert.deepEqual((await run()).completed,['b'])
  assert.deepEqual(events.filter(s=>s.startsWith('install:')),['install:shared','install:google','install:other'])
})
