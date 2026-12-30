import './fixtures/isolated-channel.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { createInterface } from 'node:readline'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexRuntimeManager } from '../../channels/core/src/codex/runtime-manager.ts'
import { AntigravityTarget } from '../../channels/core/src/antigravity-target.ts'
import { createHttpApp } from '../../channels/core/src/http.ts'
import { runtimeTargetOf } from '../../channels/core/src/targets.ts'
import type { Platform } from '../../channels/core/src/platform.ts'

const platform: Platform = {
  name: 'telegram', resolveReplyTarget: value => value, isSelf: () => true,
  startInbound: () => {}, send: async () => null, fetchAttachment: async () => '',
  instructions: () => '', replyToolDescription: '',
}
async function waitFor(check: () => boolean) {
  const until = Date.now() + 3000
  while (!check()) {
    assert.ok(Date.now() < until, 'condition timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

// Actual JSON-RPC sockets and HTTP, but no model, account, production port or
// production files. Hold resume responses to reproduce slow rollout recovery.
async function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'ka-registration-race-'))
  const sockets = new Set<Socket>()
  const resumes: Array<{ finish: (fail?: boolean) => void }> = []
  const threadStatus = { type: 'idle' }
  const socketPath = join(dir, 'rpc.sock')
  const rpc = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    createInterface({ input: socket }).on('line', line => {
      const message = JSON.parse(line)
      const send = (result: unknown) => socket.write(JSON.stringify({ id: message.id, result }) + '\n')
      if (message.method === 'initialize') send({ userAgent: 'synthetic' })
      if (message.method === 'turn/start' && message.params.input[0]?.text === 'pending') {
        const turn = {id:'restored',status:'completed',items:[{type:'agentMessage',text:'resumed'}]}
        send({turn})
        socket.write(JSON.stringify({method:'turn/completed',params:{threadId:message.params.threadId,turn}})+'\n')
      }
      if (message.method === 'thread/read') send({ thread: { id: message.params.threadId, cwd: dir, status: threadStatus } })
      if (message.method === 'thread/resume') resumes.push({ finish: (fail = false) => {
        if (fail) socket.write(JSON.stringify({ id: message.id, error: { code: -32000, message: 'synthetic resume failure' } }) + '\n')
        else send({ thread: { id: message.params.threadId, cwd: dir, status: { type: 'idle' }, turns: [] }, model: 'synthetic' })
      } })
    })
  })
  await new Promise<void>(resolve => rpc.listen(socketPath, resolve))
  const manager = new CodexRuntimeManager(platform, {
    platform: 'telegram', bindingsPath: join(dir, 'bindings.json'), externalChatId: 'synthetic', requestTimeoutMs: 1000,
  })
  t.after(async () => {
    await manager.stop()
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => rpc.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  })
  const registration = { name: 'synthetic-mate', cwd: dir, socketPath, threadId: 'synthetic-thread' }
  return { dir, manager, resumes, registration, sockets, threadStatus }
}

test('session switch holds routing across unregister/register, releases only to expected thread, and isolates siblings', async t => {
  const { manager, registration, resumes, dir, threadStatus } = await fixture(t)
  let registering = manager.register(registration)
  await waitFor(() => resumes.length === 1); resumes[0].finish(); await registering
  await assert.rejects(manager.sessionSwitch(registration.name, 'begin', undefined, '/wrong'), /workspace mismatch/)
  threadStatus.type = 'active'
  await assert.rejects(manager.sessionSwitch(registration.name, 'begin', undefined, dir), /not idle/)
  assert.equal((await manager.sessionSwitch(registration.name, 'status') as any).held, false)
  threadStatus.type = 'idle'
  await manager.sessionSwitch(registration.name, 'begin', undefined, dir)
  const held = runtimeTargetOf(registration.name)!
  await held.deliver({ content: 'synthetic pending', meta: {} })
  await manager.unregister(registration.name)
  assert.equal(runtimeTargetOf(registration.name), held)
  registering = manager.register({ ...registration, threadId: 'synthetic-new' })
  await waitFor(() => resumes.length === 2); resumes[1].finish(); await registering
  assert.equal(runtimeTargetOf(registration.name), held)
  await assert.rejects(manager.sessionSwitch(registration.name, 'release', 'wrong'), /not ready/)
  const delivered: string[] = []
  const actual = (manager as any).targets.get(registration.name).target
  actual.deliver = async (message: any) => { delivered.push(message.content) }
  await manager.sessionSwitch(registration.name, 'release', 'synthetic-new')
  await waitFor(() => runtimeTargetOf(registration.name) !== held)
  assert.deepEqual(delivered, ['synthetic pending'])
  assert.equal((await manager.sessionSwitch(registration.name, 'status') as any).held, false)
})

test('upgrade ownership survives a lost begin reply, protects foreign holds and hands off before a long turn finishes', async t => {
  const { manager, registration, resumes, dir } = await fixture(t)
  const registering = manager.register(registration)
  await waitFor(() => resumes.length === 1); resumes[0].finish(); await registering
  const {name, threadId} = registration
  const native = runtimeTargetOf(name)!
  const owner = randomUUID(), foreign = randomUUID()
  const call = (verb: string, id?: string) => manager.sessionSwitch(name, verb, threadId, dir, undefined, id) as Promise<any>
  await call('begin', owner) // Discard reply; the caller only has its journal.
  const held = runtimeTargetOf(name)!
  assert.equal((await call('status', owner)).owned, true)
  assert.equal((await call('status', foreign)).owned, false)
  assert.equal(JSON.stringify(await call('status')).includes(owner), false)
  await assert.rejects(call('release', foreign))
  await assert.rejects(call('release'))
  await assert.rejects(manager.sessionSwitch(name, 'expect', threadId, dir, 'antigravity'))
  await assert.rejects(manager.sessionSwitch(name, 'release', threadId, '/different', undefined, owner))
  const seen: string[] = []
  let finish!: () => void
  const long = new Promise<void>(resolve => { finish = resolve })
  native.deliver = async m => { seen.push(m.content); if (m.content === 'long') await long }
  native.controlTurn = command => { seen.push('/'+command.kind);return 'interrupted' }
  const stop={content:'/stop',meta:{chat_id:'synthetic',message_id:'1',telegram_owner_dm:'true'}}
  assert.match(held.controlTurn!({kind:'stop'},stop,'telegram'),/未执行/)
  await held.deliver({content:'long', meta:{}})
  await held.deliver({content:'queued', meta:{}})
  assert.equal((await call('release', owner)).released, true)
  assert.equal((await call('status', owner)).draining, true)
  await call('release', owner)
  assert.equal(held.controlTurn!({kind:'stop'},stop,'telegram'),'interrupted')
  assert.match(held.controlTurn!({kind:'clear'},stop,'telegram'),/未执行/)
  assert.deepEqual(seen, ['long','/stop'])
  finish()
  await waitFor(() => runtimeTargetOf(name) === native)
  assert.deepEqual(seen, ['long','/stop','queued'])
  await call('begin')
  await assert.rejects(call('release', owner))
  await call('release')
})

test('HTTP upgrade handoff survives Channel restart and only continues pending work on the original thread', async t => {
  const { manager, registration, resumes, dir } = await fixture(t)
  const { name, threadId } = registration
  const attach = async (mgr: CodexRuntimeManager, id: string) => {
    const n = resumes.length
    const registering = mgr.register({...registration, threadId:id})
    await waitFor(() => resumes.length > n); resumes[n].finish(); await registering
  }
  await attach(manager, threadId)
  const native = runtimeTargetOf(name)!
  const server = createHttpApp(platform, manager).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const { port } = server.address() as { port: number }
  const owner = randomUUID()
  const post = async (action: string, id = owner) => {
    const result = await fetch(`http://127.0.0.1:${port}/api/runtimes/active/${name}/session-switch`, {
      method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({action, thread_id:threadId, cwd:dir, hold_id:id}),
    })
    return result.json()
  }
  assert.equal((await post('begin', 'invalid')).ok, false)
  assert.equal((await post('begin')).result.owned, true)
  assert.equal((await post('release', randomUUID())).ok, false)
  let finish!: () => void
  native.deliver = () => new Promise<void>(resolve => { finish = resolve })
  const queue = runtimeTargetOf(name)!
  await queue.deliver({content:'in flight',meta:{}})
  await queue.deliver({content:'/stop',meta:{}}) // legacy journal
  await queue.deliver({content:'pending',meta:{}})
  assert.equal((await post('release')).result.released, true)
  assert.equal((await post('status')).result.draining, true)
  await manager.stop()
  const snapshot = () => JSON.parse(readFileSync(join(dir,'session-switches',name+'.json'),'utf8'))
  const restored = new CodexRuntimeManager(platform, {platform:'telegram', bindingsPath:join(dir,'bindings.json'), externalChatId:'synthetic'})
  try {
    const receipt = await restored.sessionSwitch(name,'status',threadId,dir,undefined,owner) as any
    assert.equal(receipt.owned, true)
    assert.equal(receipt.alive, false)
    await assert.rejects(restored.sessionSwitch(name,'release',threadId,dir,undefined,owner))
    await attach(restored, 'other-thread')
    assert.equal((await restored.sessionSwitch(name,'status',threadId,dir,undefined,owner) as any).owned, false)
    assert.equal(snapshot().held, true)
    assert.deepEqual(snapshot().entries.map((e:any)=>e.status), ['uncertain','pending','pending'])
    await attach(restored, threadId)
    await waitFor(() => !snapshot().held)
    finish() // A stale delivery must not overwrite the new owner's receipt.
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(snapshot().entries.map((e:any)=>e.status), ['uncertain','expired-control','delivered'])
    assert.equal(snapshot().upgrade, undefined)
  } finally { await restored.stop() }
})

test('ACP releases the original generation if a switch cannot create a durable queue',async t=>{
  const {manager,dir}=await fixture(t)
  const name='synthetic-agy',id='original'
  t.mock.method(AntigravityTarget,'discover',async()=>({id,cwd:dir,model:'gemini-test'}))
  let frozen=false
  t.mock.method(AntigravityTarget.prototype,'freeze',async()=>{frozen=true})
  t.mock.method(AntigravityTarget.prototype,'unfreeze',async()=>{frozen=false})
  await manager.registerAgy(name,'first')
  const original=runtimeTargetOf(name)
  writeFileSync(join(dir,'session-switches'),'not a directory')
  await assert.rejects(manager.sessionSwitch(name,'begin',id,dir,'codex'))
  assert.equal(frozen,false)
  assert.equal(runtimeTargetOf(name),original)
  assert.equal((await manager.sessionSwitch(name,'status') as any).held,false)
})

test('ACP heartbeat restores an interrupted handoff without replaying a stale turn', async t => {
  const { manager, dir } = await fixture(t)
  const name = 'synthetic-agy', id = 'native-session', generation = 'original'
  t.mock.method(AntigravityTarget, 'discover', async () => ({id, cwd:dir, model:'gemini-test'}))
  const freeze = t.mock.method(AntigravityTarget.prototype, 'freeze', async () => {})
  const unfreeze = t.mock.method(AntigravityTarget.prototype, 'unfreeze', async () => {})
  await manager.registerAgy(name, generation)
  const native = runtimeTargetOf(name) as AntigravityTarget
  const seen:string[] = []
  native.deliver = async message => {
    seen.push(message.content)
    if (message.content === 'unconfirmed') native.lastSeen = 0
  }
  const owner = randomUUID()
  const call = (action:string) => manager.sessionSwitch(name,action,id,dir,'antigravity',owner)
  await call('begin')
  for (const content of ['unconfirmed','pending']) await runtimeTargetOf(name)!.deliver({content,meta:{}})
  await call('release')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen,['unconfirmed'])
  await manager.registerAgy(name,generation)
  await waitFor(() => runtimeTargetOf(name) === native)
  assert.deepEqual(seen,['unconfirmed','pending'])
  assert.equal(freeze.mock.callCount(),1)
  assert.equal(unfreeze.mock.callCount(),1)
})

test('daemon restart restores a held first-session queue without selecting another mate', async t => {
  const { manager, dir } = await fixture(t)
  await manager.sessionSwitch('new-mate', 'begin-new', undefined, dir)
  await runtimeTargetOf('new-mate')!.deliver({ content: 'synthetic retained', meta: {} })
  await manager.stop()
  const restored = new CodexRuntimeManager(platform, { platform: 'telegram', bindingsPath: join(dir, 'bindings.json'), externalChatId: 'synthetic' })
  try {
    assert.equal((await restored.sessionSwitch('new-mate', 'status') as any).held, true)
    assert.ok(runtimeTargetOf('new-mate'))
    await assert.rejects(restored.sessionSwitch('new-mate', 'begin-new', undefined, dir), /already held/)
  } finally { await restored.stop() }
})

test('concurrent slow registration retries perform exactly one resume, including metadata changes', async t => {
  const { manager, registration, resumes, sockets } = await fixture(t)
  const calls = Array.from({ length: 20 }, (_, i) => manager.register({ ...registration, threadPath: `/synthetic/${i}` }))
  await waitFor(() => resumes.length > 0)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(resumes.length, 1)
  resumes[0].finish()
  await Promise.all(calls)
  assert.equal(resumes.length, 1)
  assert.equal(sockets.size, 1)
  const target = runtimeTargetOf(registration.name)
  await manager.register(registration)
  assert.equal(runtimeTargetOf(registration.name), target)
})

test('failed registration does not poison a queued retry', async t => {
  const { manager, registration, resumes } = await fixture(t)
  const first = assert.rejects(manager.register(registration), /synthetic resume failure/)
  const second = manager.register(registration)
  await waitFor(() => resumes.length === 1)
  resumes[0].finish(true)
  await first
  await waitFor(() => resumes.length === 2)
  resumes[1].finish()
  await second
  assert.ok(runtimeTargetOf(registration.name)?.isAlive())
})

test('different mates register independently while same-mate instance changes are ordered', async t => {
  const { manager, registration, resumes } = await fixture(t)
  const first = manager.register(registration)
  await waitFor(() => resumes.length === 1)
  const other = manager.register({ ...registration, name: 'synthetic-other' })
  await waitFor(() => resumes.length === 2)
  resumes[1].finish()
  await other
  const replacement = manager.register({ ...registration, threadId: 'synthetic-next' })
  assert.equal(resumes.length, 2)
  resumes[0].finish()
  await first
  const original = runtimeTargetOf(registration.name)
  await waitFor(() => resumes.length === 3)
  resumes[2].finish()
  await replacement
  assert.notEqual(runtimeTargetOf(registration.name), original)
})

for (const operation of ['unregister', 'stop'] as const) {
  test(`${operation} cancels an in-flight resume and queued retries without late resurrection`, async t => {
    const { manager, registration, resumes } = await fixture(t)
    const first = assert.rejects(manager.register(registration), /closed|cancelled/)
    await waitFor(() => resumes.length === 1)
    const queued = assert.rejects(manager.register(registration), /cancelled/)
    if (operation === 'stop') await manager.stop()
    else await manager.unregister(registration.name)
    await Promise.all([first, queued])
    assert.equal(runtimeTargetOf(registration.name), undefined)
    assert.equal(resumes.length, 1)
    if (operation === 'stop') await assert.rejects(manager.register(registration), /stopped/)
    else {
      const retry = manager.register(registration)
      await waitFor(() => resumes.length === 2)
      resumes[1].finish()
      await retry
      assert.ok(runtimeTargetOf(registration.name))
    }
  })
}

test('stop before a queued registration starts creates no connection', async t => {
  const { manager, registration, resumes, sockets } = await fixture(t)
  const pending = assert.rejects(manager.register(registration), /cancelled/)
  await manager.stop()
  await pending
  assert.equal(resumes.length, 0)
  assert.equal(sockets.size, 0)
})

test('concurrent fresh-thread promotions resume once and remain cancellable', async t => {
  const { manager, registration, resumes } = await fixture(t)
  await manager.register({ ...registration, allowUnpersistedThread: true })
  const original = runtimeTargetOf(registration.name)
  const promotions = Array.from({ length: 5 }, () => manager.register({ ...registration, allowUnpersistedThread: false }))
  await waitFor(() => resumes.length === 1)
  resumes[0].finish()
  await Promise.all(promotions)
  assert.equal(resumes.length, 1)
  assert.equal(runtimeTargetOf(registration.name), original)

  await manager.unregister(registration.name)
  await manager.register({ ...registration, allowUnpersistedThread: true })
  const promotion = assert.rejects(manager.register({ ...registration, allowUnpersistedThread: false }), /closed|cancelled/)
  await waitFor(() => resumes.length === 2)
  await manager.unregister(registration.name)
  await promotion
  assert.equal(runtimeTargetOf(registration.name), undefined)
})

test('isolated HTTP E2E: abandoned caller plus retries retain one background resume', async t => {
  const { manager, registration, resumes } = await fixture(t)
  const server = createHttpApp(platform, manager).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  t.after(() => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  }))
  const address = server.address() as { port: number }
  const base = `http://127.0.0.1:${address.port}`
  const controller = new AbortController()
  const post = (signal?: AbortSignal) => fetch(`${base}/api/runtimes/codex`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ name: registration.name, cwd: registration.cwd,
      socket_path: registration.socketPath, thread_id: registration.threadId }),
  })
  const abandoned = assert.rejects(post(controller.signal), /abort/i)
  await waitFor(() => resumes.length === 1)
  controller.abort()
  await abandoned
  const retries = Array.from({ length: 12 }, () => post())
  // Observe failures even if an assertion fails before responses are released.
  for (const retry of retries) void retry.catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(resumes.length, 1)
  resumes[0].finish()
  for (const response of await Promise.all(retries)) {
    assert.equal(response.status, 200)
    assert.equal((await response.json()).ok, true)
  }
  assert.equal(resumes.length, 1)
  const status = await (await fetch(`${base}/api/status`)).json()
  assert.equal(status.runtime_targets.filter((x: any) => x.name === registration.name).length, 1)
})
