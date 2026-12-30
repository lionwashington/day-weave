import test, { after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate } from 'node:timers/promises'

// Real adapter, local CLI fixture, intercepted webhook and virtual time.
// This test file runs in its own process. Set paths before importing the adapter.
const dir = mkdtempSync(join(tmpdir(), 'lark-progress-'))
after(() => rmSync(dir, { recursive: true, force: true }))
Object.assign(process.env, {
  KA_DAEMON_DATA_DIR: dir, KA_CONFIG_DIR: dir, LARK_MOCK_DIR: dir,
  PATH: join(import.meta.dirname, 'mock-bin') + ':' + process.env.PATH,
})
writeFileSync(join(dir, 'config.yaml'), JSON.stringify({
  channels: { lark: { lark_cli_bin: join(import.meta.dirname, 'fake-lark-cli.sh') } },
}))
writeFileSync(join(dir, 'secrets.yaml'), JSON.stringify({
  channels: { lark: { self_open_id: 'synthetic', groups: {
    other: { webhook_url: 'https://other.invalid' }, owner: { webhook_url: 'https://owner.invalid' },
  } } },
}))
const { initLark, larkPlatform } = await import('../lark-platform.ts')
initLark()

const prefix = '**[#2-demo]**\n\n'
const meta = { chat_id: 'owner', lark_verified_owner: 'true' }
const ack = prefix + '已收到，正在处理。'
test('webhook requires a top-level receipt and cannot expose error bodies or follow redirects',async t=>{
  let response = '{"code":9,"detail":{"code":0},"msg":"fixture-private"}'
  let options: RequestInit = {}
  t.mock.method(globalThis,'fetch',async (_url:string,init:RequestInit)=>{
    options=init
    return new Response(response)
  })
  for(const body of [response,'{"code":0,"error":"fixture-private"}','invalid fixture-private','{"ok":true}']){
    response=body
    const result=await larkPlatform.send('owner','test')
    assert.ok(result)
    assert.doesNotMatch(result,/fixture-private/)
  }
  response='{ "code" : 0 }'
  assert.equal(await larkPlatform.send('owner','test'),null)
  assert.equal(options.redirect,'error')
  assert.ok(options.signal instanceof AbortSignal)
})

test('long plain queue replies fit the webhook, preserve Unicode and stop on a missing receipt', async t => {
  const parts:string[] = []
  let failAt = 0
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    assert.equal(url,'https://owner.invalid')
    const body=String(init.body)
    assert.ok(Buffer.byteLength(body)<20_000)
    parts.push(JSON.parse(body).content.text)
    return Response.json({code:parts.length===failAt ? 1 : 0})
  })
  const text='等待消息 7\n'+('🚥一\n\t"\u0001'.repeat(5000))
  assert.equal(await larkPlatform.send('owner',text),null)
  assert.ok(parts.length>=3)
  assert.equal(parts.join(''),text)
  assert.ok(parts.every(s=>Buffer.from(s).toString()===s))
  const firstTwo=parts.splice(0).slice(0,2)
  failAt=2
  assert.ok(await larkPlatform.send('owner',text))
  assert.deepEqual(parts,firstTwo)
})

function setup(t: TestContext, failure: 'create' | 'send' | 'update' | 'none',
  onPost?: (options: RequestInit, index: number) => Promise<void>) {
  process.env.LARK_MOCK_CARDKIT_FAIL = failure === 'create' ? '1' : '0'
  process.env.LARK_MOCK_CARDKIT_SEND_FAIL = failure === 'send' ? '1' : '0'
  process.env.LARK_MOCK_CARDKIT_UPDATE_FAIL = failure === 'update' ? '1' : '0'
  const posts: string[] = []
  const targets: string[] = []
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    targets.push(url)
    posts.push(JSON.parse(String(options.body)).content.text)
    await onPost?.(options, posts.length)
    return Response.json({ code: 0 })
  })
  const advance = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate() }
  const controller = new AbortController()
  t.after(() => controller.abort())
  const start = (source: Record<string, string> = meta) =>
    larkPlatform.startStream!('owner', prefix + '…', { prefix, signal: controller.signal, meta: source })
  return { posts, targets, advance, controller, start }
}

for (const failure of ['create', 'send', 'update'] as const) {
  test(`CardKit ${failure} failure: private, paced progress to the origin only`, async t => {
    const { posts, targets, advance, controller, start } = setup(t, failure)
    const handle = await start()
    for (let i = 0; i < 5; i++) await larkPlatform.updateStream!(handle, prefix + 'private draft')
    await advance(2_999)
    assert.deepEqual(posts, [])
    await advance(1)
    assert.deepEqual(posts, [ack])
    await advance(60_000)
    await advance(119_999)
    assert.deepEqual(posts, [ack, prefix + '已等待 1 分钟，尚未收到最终结果。'])
    await advance(1)
    assert.equal(posts[2], prefix + '已等待 3 分钟，尚未收到最终结果。')
    await advance(240_000)
    await advance(299_999)
    assert.equal(posts.length, 4)
    await advance(1)
    assert.equal(posts[4], prefix + '已等待 12 分钟，尚未收到最终结果。')
    controller.abort()
    assert.equal(await larkPlatform.finishStream!(handle, prefix + 'complete'), null)
    await advance(600_000)
    assert.equal(posts.length, 6)
    assert.equal(posts[5], prefix + 'complete')
    assert.deepEqual(new Set(targets), new Set(['https://owner.invalid']))
    assert.match(readFileSync(join(dir, 'channel.log'), 'utf8'), /code=99991672/)
    assert.doesNotMatch(readFileSync(join(dir, 'channel.log'), 'utf8'), /private error fixture/)
  })
}

test('a turn finishing just before three seconds sends only the final answer', async t => {
  const { posts, advance, controller, start } = setup(t, 'create')
  const handle = await start()
  await advance(2_999)
  controller.abort()
  await larkPlatform.finishStream!(handle, 'done')
  await advance(60_000)
  assert.deepEqual(posts, ['done'])
})

test('no webhook progress when the card works or only its final update fails', async t => {
  const { posts, advance, controller, start } = setup(t, 'none')
  const handle = await start()
  await larkPlatform.updateStream!(handle, 'streamed')
  await advance(300_000)
  assert.deepEqual(posts, [])
  process.env.LARK_MOCK_CARDKIT_UPDATE_FAIL = '1'
  controller.abort()
  await larkPlatform.finishStream!(handle, 'done')
  await advance(300_000)
  assert.deepEqual(posts, ['done'])
})

test('a lost final card receipt must not resend the answer as a second message',async t=>{
  const {posts,start,controller}=setup(t,'none')
  const handle=await start()
  controller.abort()
  process.env.LARK_MOCK_CARDKIT_UPDATE_FAIL='lost'
  const result=await larkPlatform.finishStream!(handle,'final')
  assert.deepEqual(posts,[])
  assert.match(result!,/unconfirmed/)
})

test('never notify for scheduled, peer, missing or mismatched owner metadata', async t => {
  const { posts, advance, start } = setup(t, 'create')
  for (const source of [{ source: 'cron' }, { source: 'cc' }, {}, { ...meta, chat_id: 'other' }]) {
    await start(source)
  }
  await advance(300_000)
  assert.deepEqual(posts, [])
})

test('a turn settling while CardKit is pending never starts a timer', async t => {
  const { posts, advance, controller, start } = setup(t, 'create')
  const pending = start()
  controller.abort()
  const handle = await pending
  await advance(60_000)
  assert.deepEqual(posts, [])
  await larkPlatform.finishStream!(handle, 'done')
  assert.deepEqual(posts, ['done'])
})

test('an in-flight failed progress POST cannot duplicate or swallow the final answer', async t => {
  let release!: () => void
  let bounded = false
  const gate = new Promise<void>(resolve => { release = resolve })
  const { posts, advance, controller, start } = setup(t, 'create', async (options, index) => {
    if (index === 1) {
      bounded = options.signal instanceof AbortSignal
      await gate
      throw new Error('private error fixture')
    }
  })
  const handle = await start()
  await advance(3_000)
  assert.equal(bounded, true)
  controller.abort()
  const final = larkPlatform.finishStream!(handle, 'done')
  await setImmediate()
  assert.deepEqual(posts, [ack])
  release()
  assert.equal(await final, null)
  await advance(300_000)
  assert.deepEqual(posts, [ack, 'done'])
  assert.doesNotMatch(readFileSync(join(dir, 'channel.log'), 'utf8'), /private error fixture/)
})
