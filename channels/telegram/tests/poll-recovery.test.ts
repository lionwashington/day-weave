import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { classifyPollFailure, pollBudget, TelegramPoller } from '../poll-recovery.ts'
import { connectClient, startDaemon, startMockTelegram, waitFor } from './harness.ts'

const msg = (id: number, age = 0) => ({ update_id: id, message: {
  message_id: id, from: { id: 12345 }, chat: { id: 12345 }, text: 'to reader: once-' + id,
  date: Math.floor(Date.now() / 1000) - age,
} })
const status = (url: string) => fetch(url + '/api/status').then(r => r.json())
const logs = (dir: string) => readFileSync(join(dir, 'channel.log'), 'utf8')

test('classification preserves only safe fields; larger retry floor wins', () => {
  assert.deepEqual(classifyPollFailure(200, {
    error_code: 429, description: 'private', parameters: { retry_after: 7, extra: 'private' },
  }, '5'), { kind: 'rate_limit', http_status: 200, api_code: 429, retry_after_ms: 7000 })
  assert.equal(classifyPollFailure(429, {parameters:{retry_after:2}}, '6').retry_after_ms, 6000)
  assert.equal(classifyPollFailure(429, {}, '999999999999999999').retry_after_ms, 0)
  assert.equal(classifyPollFailure(429, {}, '2400000').retry_after_ms, 2400000000)
  assert.equal(classifyPollFailure(401, {}, null).kind, 'auth')
  assert.equal(classifyPollFailure(200, {error_code:409}, null).kind, 'conflict')
  assert.equal(classifyPollFailure(null, null, null, 'dns').kind, 'dns')
  assert.equal(classifyPollFailure(502, null, null).kind, 'upstream')
  assert.equal(classifyPollFailure(200, null, null).kind, 'invalid_response')
  assert.deepEqual(pollBudget(25, 35000, true), {timeout:3, deadline:8000})
  assert.deepEqual(pollBudget(1, 1200, true), {timeout:1, deadline:1200})
  assert.deepEqual(pollBudget(25, 0, false), {timeout:25, deadline:500000})
  assert.equal(pollBudget(25, Infinity, false).deadline,35000)
  assert.equal(pollBudget(25, 125.5, false).deadline,126)
})

test('arrival lag ignores replays, non-owner messages, missing dates and clock skew', () => {
  const poller = new TelegramPoller('https://example.invalid', 'fake',
    {poll_timeout:25, poll_hard_timeout_ms:35000}, () => {})
  const item = msg(1) as any
  const now = item.message.date * 1000 + 4000
  poller.observe([item], 12345, now)
  poller.observe([item], 12345, now + 3000)
  poller.observe([msg(2, 80)] as any, 67890, now)
  poller.observe([{update_id:3, message:{from:{id:12345}}}] as any, 12345, now)
  assert.equal(poller.status().last_message_lag_ms, 4000)
  poller.observe([msg(4, -20)] as any, 12345, now)
  assert.equal(poller.status().last_message_lag_ms, 0)
  assert.equal(poller.status().max_message_lag_ms, 4000)
  poller.close()
})

test('two 502s, then silent socket: one consumer, fresh pool, bounded probe, committed offset', async t => {
  const polls: {at:number, offset:number, timeout:number, socket:object}[] = []
  let active = 0, peak = 0
  const mock = await startMockTelegram((req, res) => {
    polls.push({ at: performance.now(), offset:req.body.offset, timeout:req.body.timeout, socket:req.socket })
    peak = Math.max(++active, peak)
    res.once('close', () => active--)
    if (polls.length === 1) res.status(502).send('private-proxy-page')
    else if (polls.length === 2) res.status(502).json({ok:false,error_code:502,description:'private-failure'})
    else if (polls.length === 3) return true // never send a single byte
    else return false
    return true
  })
  const daemon = await startDaemon({apiRoot:mock.url, pollTimeout:25, initialState:{offset:123}})
  const client = await connectClient(daemon.baseUrl,'reader')
  try {
    mock.push(msg(123, 10))
    assert.ok(await waitFor(() => polls.length >= 3, 6000))
    const fault = await status(daemon.baseUrl)
    assert.equal(fault.inbound_health,'degraded')
    assert.equal(fault.poll_probe,true)
    assert.equal(fault.last_poll_error.api_code,502)
    assert.equal(fault.last_poll_error.http_status,502)
    assert.equal(fault.last_poll_error.kind,'upstream')
    assert.ok(fault.poll_outage_ms >= 2900)
    assert.equal(fault.poll_pool_resets_total,1)
    assert.ok(polls[0].socket === polls[1].socket)
    assert.ok(polls[1].socket !== polls[2].socket)
    assert.ok(await waitFor(() => polls.length >= 5 && client.received.length > 0, 14500))
    const ms = Math.round(polls[3].at - polls[0].at)
    t.diagnostic('time to fourth request: ' + ms + 'ms; peak consumers: ' + peak)
    assert.ok(ms >= 13900 && ms < 18500)
    assert.deepEqual(polls.slice(0,5).map(p=>p.timeout),[25,3,3,3,25])
    assert.deepEqual(polls.slice(0,5).map(p=>p.offset),[123,123,123,123,124])
    assert.equal(peak,1)
    assert.deepEqual(client.received.map(m=>m.content),['once-123'])
    const ready = await status(daemon.baseUrl)
    assert.equal(ready.inbound_health,'healthy')
    assert.equal(ready.poll_errors_total,3)
    assert.equal(ready.last_poll_error.kind,'timeout')
    assert.equal(ready.last_poll_error.http_status,null)
    assert.ok(ready.last_poll_error.elapsed_ms >= 7900)
    assert.equal(ready.poll_probe,false)
    assert.equal(ready.poll_recoveries_total,1)
    assert.equal(ready.poll_outage_ms,0)
    assert.ok(ready.last_poll_outage_ms >= 13900)
    assert.ok(ready.last_message_lag_ms >= 20000)
    const log = logs(daemon.dataDir)
    assert.match(log,/"http_status":502,"api_code":null/)
    assert.doesNotMatch(log + JSON.stringify(ready), /test-token|private-proxy-page|private-failure|once-123|\/bot[^/]+\/getUpdates/)
  } finally { await client.close(); await daemon.stop(); await mock.close() }
})

test('429 at bootstrap and steady polling: honor both retry floors, never re-anchor', async () => {
  const polls: {at:number,offset:number,timeout:number}[] = []
  const mock = await startMockTelegram((req,res) => {
    polls.push({at: performance.now(), offset:req.body.offset, timeout:req.body.timeout})
    if (polls.length === 1) res.status(429).json({
      ok:false, error_code:429, parameters:{retry_after:4}, description:'private-limit',
    })
    else if (polls.length === 2) res.status(429).set('Retry-After','4').send('private-html')
    else return false
    return true
  })
  const daemon = await startDaemon({apiRoot:mock.url, pollTimeout:25})
  const client = await connectClient(daemon.baseUrl,'reader')
  try {
    const fault = await status(daemon.baseUrl)
    assert.equal(fault.last_poll_error.phase,'anchor')
    assert.equal(fault.last_poll_error.kind,'rate_limit')
    assert.equal(fault.last_poll_error.retry_after_ms,4000)
    assert.ok(fault.poll_retry_in_ms > 0)
    mock.push(msg(42))
    assert.ok(await waitFor(() => polls.length >= 4 && client.received.length > 0, 11500))
    for (const i of [1,2]) assert.ok(polls[i].at - polls[i-1].at >= 4000)
    assert.deepEqual(polls.slice(0,4).map(p=>p.timeout),[0,3,3,25])
    assert.deepEqual(polls.slice(0,4).map(p=>p.offset),[-1,0,0,43])
    assert.deepEqual(client.received.map(m=>m.content),['once-42'])
    const ready = await status(daemon.baseUrl)
    assert.equal(ready.last_poll_error.phase,'getUpdates')
    assert.equal(ready.last_poll_error.http_status,429)
    assert.equal(ready.poll_pool_resets_total,0)
    assert.equal(ready.poll_recoveries_total,1)
    assert.equal(ready.inbound_health,'healthy')
    assert.doesNotMatch(logs(daemon.dataDir)+JSON.stringify(ready),/private-limit|private-html|test-token/)
  } finally { await client.close(); await daemon.stop(); await mock.close() }
})

test('partial response times out; reset after network error leaves an in-flight reply intact', async () => {
  let attempt = 0
  let release: (() => void) | undefined
  const mock = await startMockTelegram((_req,res) => {
    if (++attempt === 1) res.write('{"ok":true,"result":[')
    else if (attempt === 2) res.destroy()
    else return false
    return true
  }, (req,res) => {
    release = () => res.json({ok:true,result:{
      message_id:1, date:Math.floor(Date.now()/1000), chat:{id:12345}, text:req.body.text,
    }})
    return true
  })
  const daemon = await startDaemon({apiRoot:mock.url, pollTimeout:1, pollHardTimeoutMs:2500, initialState:{offset:1}})
  const client = await connectClient(daemon.baseUrl,'reader')
  try {
    assert.ok(await waitFor(async () => (await status(daemon.baseUrl)).last_poll_error?.kind === 'timeout'))
    const reply = client.client.callTool({name:'reply',arguments:{chat_id:'12345',text:'outbound'}})
    assert.ok(await waitFor(() => !!release))
    assert.ok(await waitFor(async () => (await status(daemon.baseUrl)).poll_pool_resets_total === 1, 7000))
    release!()
    assert.equal((await reply).isError ?? false,false)
    assert.equal(mock.sendAttempts(),1)
    assert.match(logs(daemon.dataDir), /"kind":"timeout","http_status":200/)
    assert.match(logs(daemon.dataDir), /"kind":"network","http_status":null/)
    assert.ok(await waitFor(async () => (await status(daemon.baseUrl)).inbound_health === 'healthy'))
  } finally { await client.close(); await daemon.stop(); await mock.close() }
})
