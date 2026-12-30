import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BindingStore } from '../../channels/core/src/bindings.ts'
import { AppServerClient } from '../../channels/core/src/codex/app-server-client.ts'
import { buildCodexTurnInput, CodexChannelTarget, type CodexChannelEvent } from '../../channels/core/src/codex/channel-target.ts'

const fake = fileURLToPath(new URL('../codex-app-server/fake-app-server.mjs', import.meta.url))

function client(statePath: string, extraEnv: Record<string, string> = {}): AppServerClient {
  return new AppServerClient({
    command: process.execPath,
    args: [fake],
    env: { ...process.env, ...extraEnv, FAKE_CODEX_STATE: statePath },
    requestTimeoutMs: 5_000,
  })
}

function target(dir: string, appServer: AppServerClient, events: CodexChannelEvent[], turnInactivityTimeoutMs?: number, completionPollIntervalMs?: number, completionNotificationGraceMs?: number, turnStartTimeoutMs?: number, threadResumeTimeoutMs?: number): CodexChannelTarget {
  return new CodexChannelTarget({
    name: 'codex-main',
    platform: 'telegram',
    externalChatId: 'chat-1',
    cwd: dir,
    client: appServer,
    bindings: new BindingStore(join(dir, 'bindings.json')),
    turnInactivityTimeoutMs,
    completionPollIntervalMs,
    completionNotificationGraceMs,
    turnStartTimeoutMs,
    threadResumeTimeoutMs,
    onEvent: event => { events.push(event) },
  })
}

test('maps downloaded platform images to Codex localImage input', () => {
  assert.deepEqual(buildCodexTurnInput({
    content: 'describe this',
    meta: { attachment_path: '/tmp/photo.jpg', attachment_kind: 'photo' },
  }), [
    { type: 'text', text: 'describe this', text_elements: [] },
    { type: 'localImage', path: '/tmp/photo.jpg' },
  ])
  assert.deepEqual(buildCodexTurnInput({
    content: '[attachment: notes.pdf]',
    meta: { attachment_path: '/tmp/notes.pdf', attachment_kind: 'document' },
  }), [{ type: 'text', text: '[attachment: notes.pdf]\n\nLocal attachment path: /tmp/notes.pdf', text_elements: [] }])
})

test('channel never overrides Codex session settings on create, resume or turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-model-lifecycle-'))
  const statePath = join(dir, 'fake-state.json')
  const appServer = client(statePath)
  try {
    const first = target(dir, appServer, [])
    await first.deliver({ content: 'first', meta: {} })
    first.shutdown()
    const resumed = target(dir, appServer, [])
    await resumed.connect()
    await resumed.deliver({ content: 'second', meta: {} })
    resumed.shutdown()
    const requests = JSON.parse(readFileSync(statePath, 'utf8')).requests
    const lifecycle = requests.filter((r: any) => ['thread/start', 'thread/resume', 'turn/start'].includes(r.method))
    assert.deepEqual(lifecycle.map((r: any) => r.method), ['thread/start','turn/start','thread/resume','turn/start'])
    for (const r of lifecycle) {
      assert.equal(Object.hasOwn(r.params, 'model'), false, r.method)
      assert.equal(Object.hasOwn(r.params, 'effort'), false, r.method)
    }
    assert.equal(lifecycle[1].params.threadId, lifecycle[3].params.threadId)
  } finally { await appServer.stop() }
})

test('uses the completed turn item when no agent-message delta was emitted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-final-item-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  await target(dir, appServer, events).deliver({ content: 'final-item-only', meta: {} })
  assert.equal(events.find(event => event.type === 'final')?.text, 'echo:final-item-only')
  await appServer.stop()
})

test('preserves paragraph boundaries between assistant message items', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-message-boundaries-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  await target(dir, appServer, events).deliver({ content: 'multi-agent-messages', meta: {} })
  const streamed = events
    .filter((event): event is Extract<CodexChannelEvent, { type: 'text-delta' }> => event.type === 'text-delta')
    .map(event => event.delta)
    .join('')
  assert.equal(streamed, 'first message\n\nsecond message\n\nthird message')
  assert.equal(events.find(event => event.type === 'final')?.text, streamed)
  await appServer.stop()
})

test('polls thread state when a multi-client App Server omits turn/completed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-poll-completion-'))
  const statePath = join(dir, 'fake-state.json')
  const events: CodexChannelEvent[] = []
  const appServer = client(statePath, { FAKE_SUPPRESS_TURN_COMPLETED: '1' })
  const runtime = target(dir, appServer, events, undefined, 10, 20)
  try {
    await runtime.deliver({ content: 'poll-fallback', meta: {} })
    assert.equal(runtime.isBusy(), false, 'recovered completion must release the next delivery')
    await runtime.deliver({ content: 'next-message', meta: {} })
    assert.equal(runtime.isBusy(), false)
    assert.equal(events.filter(e => e.type === 'final').length, 2)
  } finally { await appServer.stop() }
  assert.equal(events.find(event => event.type === 'final')?.text, 'echo:poll-fallback')
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.ok(state.requests.some((r: any) => r.method === 'thread/turns/list' && r.params.itemsView === 'full'))
  assert.ok(!state.requests.some((r: any) => r.method === 'thread/read' && r.params.includeTurns))
})

test('a start queued behind turn/start response during the fallback read cannot strand that same turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-start-notice-'))
  const app = client(join(dir, 'state.json'), { FAKE_SUPPRESS_TURN_COMPLETED: '1' })
  const runtime = target(dir, app, [], undefined, 15, 5)
  const emit = app.emit.bind(app)
  let delayed: any
  app.emit = ((name: string, ...args: any[]) => {
    if (name === 'notification' && args[0]?.method === 'turn/started') { delayed = args[0]; return true }
    return emit(name, ...args)
  }) as typeof app.emit
  const request = app.request.bind(app)
  app.request = async (method, params: any, timeout) => {
    const result = await request(method, params, timeout)
    if (method === 'thread/turns/list' && delayed && result.data[0]?.status === 'completed') {
      emit('notification', delayed)
      delayed = undefined
    }
    return result
  }
  try {
    await runtime.deliver({content:'ordered',meta:{}})
    assert.equal(runtime.isBusy(), false)
  } finally { runtime.shutdown(); await app.stop() }
})

test('late poll and old completion cannot release a newer TUI turn; missing idle recovers without full history', {timeout:5000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-busy-race-'))
  const app = client(join(dir, 'state.json'), { FAKE_SUPPRESS_TURN_COMPLETED: '1' })
  const events: CodexChannelEvent[] = []
  const runtime = target(dir, app, events, undefined, 15, 5)
  const request = app.request.bind(app)
  let old: any, threadId = '', probes = 0
  const notify = (method: string, turn: any) => app.emit('notification', { method, params: { threadId, turn } })
  app.request = async (method, params: any, timeout) => {
    if (method === 'thread/read' && !params.includeTurns && old && probes < 2) {
      probes++
      assert.equal(events.filter(e => e.type === 'turn-started').length, 1)
      return { thread: { id: threadId, status: { type: probes > 1 ? 'idle' : 'active' } } }
    }
    const r = await request(method, params, timeout)
    if (method === 'thread/turns/list' && !old) {
      threadId = params.threadId
      old = r.data[0]
      notify('turn/started', { id: 'newer', status: 'inProgress' })
    }
    return r
  }
  try {
    await runtime.deliver({ content: 'first', meta: {} })
    assert.equal(runtime.isBusy(), true)
    notify('turn/completed', old)
    assert.equal(runtime.isBusy(), true)
    await runtime.deliver({ content: 'second', meta: {} })
    assert.equal(probes, 2)
    assert.equal(runtime.isBusy(), false)
  } finally { runtime.shutdown(); await app.stop() }
})

test('lets delayed completion notifications preserve streaming before the polling fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-poll-stream-race-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'), { FAKE_COMPLETION_NOTIFICATION_DELAY_MS: '50' })
  await target(dir, appServer, events, undefined, 5, 1_000).deliver({ content: 'delayed-stream', meta: {} })
  const deltaIndex = events.findIndex(event => event.type === 'text-delta')
  const finalIndex = events.findIndex(event => event.type === 'final')
  assert.ok(deltaIndex >= 0, 'the polling fallback must not detach before the delayed delta arrives')
  assert.ok(finalIndex > deltaIndex, 'the streamed delta must be observed before the final event')
  assert.equal(events[finalIndex]?.text, 'echo:delayed-stream')
  await appServer.stop()
})

test('serializes turns, emits normalized events, and persists a durable binding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-target-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  const runtime = target(dir, appServer, events)

  await Promise.all([
    runtime.deliver({ content: 'first', meta: { chat_id: 'chat-1' } }),
    runtime.deliver({ content: 'second', meta: { chat_id: 'chat-1' } }),
  ])

  assert.deepEqual(events.filter(event => event.type === 'final').map(event => event.text), ['echo:first', 'echo:second'])
  const stored = new BindingStore(join(dir, 'bindings.json')).list()[0]
  assert.match(stored.runtimeSessionId, /^thread-/)
  assert.equal(stored.activeTurnId, undefined)
  await appServer.stop()
})

test('maps an ordered image batch into one turn/start input', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-multi-image-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  const request = appServer.request.bind(appServer)
  let observedInput: any[] = []
  appServer.request = ((method: string, params?: any, timeoutMs?: number) => {
    if (method === 'turn/start') observedInput = params.input
    return request(method, params, timeoutMs)
  }) as AppServerClient['request']
  const cache=join(dir,'attachments');mkdirSync(cache);for(const n of ['one.jpg','two.png'])writeFileSync(join(cache,n),n)
  await target(dir, appServer, events).deliver({
    content: 'compare together', meta: {},
    attachments: [
      { path: join(cache,'one.jpg'), kind: 'photo' },
      { path: join(cache,'two.png'), kind: 'image' },
    ],
  })
  assert.deepEqual(observedInput.map(item => item.type), ['text', 'localImage', 'localImage'])
  assert.ok(observedInput.slice(1).every(x=>x.path.startsWith(join(dir,'.telegram-attachments/codex-main/in-'))))
  assert.deepEqual(observedInput.slice(1).map(x=>readFileSync(x.path,'utf8')),['one.jpg','two.png'])
  await appServer.stop()
})

test('allows a mutating turn/start request to wait longer than ordinary RPCs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-turn-start-timeout-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  const request = appServer.request.bind(appServer)
  let observedTimeout: number | undefined
  appServer.request = ((method: string, params?: unknown, timeoutMs?: number) => {
    if (method === 'turn/start') observedTimeout = timeoutMs
    return request(method, params, timeoutMs)
  }) as AppServerClient['request']

  await target(dir, appServer, events).deliver({ content: 'slow-accept', meta: {} })

  assert.equal(observedTimeout, 10 * 60_000)
  assert.equal(events.find(event => event.type === 'final')?.text, 'echo:slow-accept')
  await appServer.stop()
})

test('detaches the completion watcher when turn/start times out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-late-turn-start-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  const runtime = target(dir, appServer, events)

  await runtime.deliver({ content: 'seed', meta: {} })
  events.length = 0
  const threadId = new BindingStore(join(dir, 'bindings.json')).list()[0].runtimeSessionId
  const request = appServer.request.bind(appServer)
  appServer.request = ((method: string, params?: unknown, timeoutMs?: number) => {
    if (method !== 'turn/start') return request(method, params, timeoutMs)
    return new Promise((_, reject) => setTimeout(() => reject(new Error('app-server request timed out: turn/start (5ms)')), 5))
  }) as AppServerClient['request']

  await assert.rejects(runtime.deliver({ content: 'late-start', meta: {} }), /turn\/start/)
  appServer.emit('notification', { method: 'turn/started', params: { threadId, turn: { id: 'late-turn' } } })
  appServer.emit('notification', { method: 'item/agentMessage/delta', params: { threadId, turnId: 'late-turn', itemId: 'answer', delta: 'must-not-repeat' } })
  appServer.emit('notification', { method: 'turn/completed', params: { threadId, turn: { id: 'late-turn', status: 'completed' } } })
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(events.map(event => event.type), ['error'])
  await appServer.stop()
})

test('resumes the persisted thread after the App Server process changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-resume-'))
  const statePath = join(dir, 'fake-state.json')
  const firstClient = client(statePath)
  await target(dir, firstClient, []).deliver({ content: 'first', meta: {} })
  await firstClient.stop()

  const secondClient = client(statePath)
  const request = secondClient.request.bind(secondClient)
  let observedResumeTimeout: number | undefined
  secondClient.request = ((method: string, params?: unknown, timeoutMs?: number) => {
    if (method === 'thread/resume') observedResumeTimeout = timeoutMs
    return request(method, params, timeoutMs)
  }) as AppServerClient['request']
  const events: CodexChannelEvent[] = []
  await target(dir, secondClient, events).deliver({ content: 'second', meta: {} })
  assert.equal(observedResumeTimeout, 10 * 60_000)
  assert.deepEqual(events.filter(event => event.type === 'final').map(event => event.text), ['echo:second'])
  const bindings = new BindingStore(join(dir, 'bindings.json')).list()
  assert.equal(bindings.length, 1)
  assert.equal(bindings[0].runtimeSessionId, 'thread-1')
  await secondClient.stop()
})

test('forces no-approval full-access policy for new, resumed, and subsequent turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-policy-'))
  const statePath = join(dir, 'fake-state.json')
  const firstClient = client(statePath)
  await target(dir, firstClient, []).deliver({ content: 'first', meta: {} })
  await firstClient.stop()

  const secondClient = client(statePath)
  await target(dir, secondClient, []).deliver({ content: 'second', meta: {} })
  await secondClient.stop()

  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  const startedThread = state.requests.find((request: any) => request.method === 'thread/start')
  const resumedThread = state.requests.find((request: any) => request.method === 'thread/resume')
  const turns = state.requests.filter((request: any) => request.method === 'turn/start')
  assert.equal(startedThread.params.approvalPolicy, 'never')
  assert.equal(startedThread.params.sandbox, 'danger-full-access')
  assert.equal(resumedThread.params.approvalPolicy, 'never')
  assert.equal(resumedThread.params.excludeTurns, true)
  assert.equal(resumedThread.params.sandbox, 'danger-full-access')
  assert.ok(turns.every((request: any) => request.params.approvalPolicy === 'never'))
  assert.ok(turns.every((request: any) => request.params.sandboxPolicy?.type === 'dangerFullAccess'))
})

test('interrupts only the active turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-interrupt-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  const runtime = target(dir, appServer, events)
  const delivered = runtime.deliver({ content: 'wait-for-interrupt', meta: {} })
  while (!events.some(event => event.type === 'turn-started')) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(await runtime.interrupt(), true)
  await delivered
  assert.equal(events.find(event => event.type === 'turn-completed')?.status, 'interrupted')
  await appServer.stop()
})

test('/stop bypasses the FIFO and interrupts the active turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-stop-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  const runtime = target(dir, appServer, events)
  const meta={chat_id:'chat-1',message_id:'1',telegram_owner_dm:'true'}
  const active = runtime.deliver({ content: 'wait-for-interrupt', meta })
  while (!events.some(event => event.type === 'turn-started')) await new Promise(resolve => setTimeout(resolve, 5))
  assert.match(runtime.controlTurn({kind:'stop'}, { content: '/stop', meta:{...meta,message_id:'2'} }),/Interrupt requested/)
  await active
  assert.equal(events.find(event => event.type === 'turn-completed')?.status, 'interrupted')
  await appServer.stop()
})

test('stop during delayed turn/start binds only the accepted ID and does not interrupt its successor',{timeout:10000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),'late-codex-id-'))
  const events:CodexChannelEvent[]=[], app=client(join(dir,'state.json'))
  const runtime=target(dir,app,events), meta={chat_id:'chat-1',telegram_owner_dm:'true',message_id:'one'}
  const started=Promise.withResolvers<string>(), release=Promise.withResolvers<void>()
  const original=app.request.bind(app), cancelled:string[]=[]
  app.request=async(method,params:any,timeout)=>{
    if(method==='turn/interrupt')cancelled.push(params.turnId)
    const answer=await original(method,params,timeout)
    if(method==='turn/start' && params.input[0].text==='wait-for-interrupt'){
      started.resolve(answer.turn.id);await release.promise
    }
    return answer
  }
  try {
    const first=runtime.deliver({content:'wait-for-interrupt',meta})
    const id=await started.promise
    const next=runtime.deliver({content:'safe',meta:{...meta,message_id:'two'}})
    const stop=()=>runtime.controlTurn({kind:'stop'},{content:'/stop',meta:{...meta,message_id:'three'}})
    assert.match(stop(),/已请求停止/)
    assert.match(stop(),/未重复/)
    assert.deepEqual(cancelled,[])
    release.resolve()
    await Promise.all([first,next])
    assert.deepEqual(cancelled,[id])
    assert.deepEqual(events.filter(e=>e.type==='final').map(e=>e.text),['echo:safe'])
    assert.equal(runtime.isBusy(),false)
  } finally { release.resolve();runtime.shutdown();await app.stop() }
})

test('refreshes the inactivity timeout while a long-running turn is making progress', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-active-timeout-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  const runtime = target(dir, appServer, events, 500)
  const delivered = runtime.deliver({ content: 'wait-for-interrupt', meta: {} })
  while (!events.some(event => event.type === 'turn-started')) await new Promise(resolve => setTimeout(resolve, 5))
  const started = events.find(event => event.type === 'turn-started') as Extract<CodexChannelEvent, { type: 'turn-started' }>
  await new Promise(resolve => setTimeout(resolve, 100))
  appServer.emit('notification', {
    method: 'item/reasoning/summaryTextDelta',
    params: { threadId: started.threadId, turnId: started.turnId, delta: 'still working' },
  })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(await runtime.interrupt(), true)
  await delivered
  assert.equal(events.find(event => event.type === 'turn-completed')?.status, 'interrupted')
  await appServer.stop()
})

test('fails an active turn promptly and resumes the binding on the next queued message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-recover-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  const runtime = target(dir, appServer, events)
  await assert.rejects(
    runtime.deliver({ content: 'crash-process', meta: {} }),
    /exited during an active turn/,
  )
  await runtime.deliver({ content: 'after-restart', meta: {} })
  assert.equal(events.find(event => event.type === 'final')?.text, 'echo:after-restart')
  await appServer.stop()
})

test('classifies a transport close separately and does not leak an unhandled rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-disconnect-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  const runtime = target(dir, appServer, events)
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const delivered = runtime.deliver({ content: 'wait-for-interrupt', meta: {} })
    while (!events.some(event => event.type === 'turn-started')) await new Promise(resolve => setTimeout(resolve, 5))
    const error = new Error('simulated local WebSocket reset')
    ;(appServer as any).failAll(error)
    appServer.emit('transport-close', { transport: 'websocket', error })
    await assert.rejects(delivered, /connection was lost during an active turn/)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
    await appServer.stop()
  }
})

test('contains simultaneous transport closes from two Codex targets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ka-codex-dual-disconnect-'))
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  const clients = [client(join(root, 'main-state.json')), client(join(root, 'mate-state.json'))]
  const events: CodexChannelEvent[][] = [[], []]
  const targets = clients.map((appServer, index) => {
    const dir = join(root, String(index))
    mkdirSync(dir)
    return target(dir, appServer, events[index])
  })
  try {
    const deliveries = targets.map(runtime => runtime.deliver({ content: 'wait-for-interrupt', meta: {} }))
    while (events.some(list => !list.some(event => event.type === 'turn-started'))) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    for (const appServer of clients) {
      const error = new Error('simultaneous local WebSocket reset')
      ;(appServer as any).failAll(error)
      appServer.emit('transport-close', { transport: 'websocket', error })
    }
    const settled = await Promise.allSettled(deliveries)
    assert.ok(settled.every(result => result.status === 'rejected' && /connection was lost/.test(String(result.reason))))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
    await Promise.all(clients.map(appServer => appServer.stop()))
  }
})

test('waits for a TUI-owned turn before starting a Telegram turn on the shared thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-codex-shared-thread-'))
  const events: CodexChannelEvent[] = []
  const appServer = client(join(dir, 'fake-state.json'))
  const runtime = target(dir, appServer, events)
  await runtime.deliver({ content: 'seed', meta: {} })
  events.length = 0
  const threadId = new BindingStore(join(dir, 'bindings.json')).list()[0].runtimeSessionId
  appServer.emit('notification', { method: 'turn/started', params: { threadId, turn: { id: 'tui-turn' } } })
  const telegramTurn = runtime.deliver({ content: 'from-telegram', meta: {} })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(events.some(event => event.type === 'turn-started'), false)
  appServer.emit('notification', { method: 'turn/completed', params: { threadId, turn: { id: 'tui-turn', status: 'completed' } } })
  await telegramTurn
  assert.equal(events.find(event => event.type === 'final')?.text, 'echo:from-telegram')
  await appServer.stop()
})
