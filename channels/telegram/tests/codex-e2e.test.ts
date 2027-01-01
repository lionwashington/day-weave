import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectClient, startDaemon, startMockTelegram, waitFor } from './harness.ts'
import { startFakeSocketServer } from '../../../tests/codex-app-server/fake-socket-server.mjs'

const fake = fileURLToPath(new URL('../../../tests/codex-app-server/fake-app-server.mjs', import.meta.url))

async function waitForAsync(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return predicate()
}

test('Telegram posts one original per owner turn, including missing deltas and uncertain receipts', async t => {
  const telegram=await startMockTelegram()
  const daemon=await startDaemon({apiRoot:telegram.url})
  t.after(async()=>{await daemon.stop();await telegram.close()})
  const cwd=daemon.dataDir, socketPath=join(cwd,'server.sock'), statePath=join(cwd,'fake.json')
  const dir=join(cwd,'codex-fixture/generated_images/thread-1')
  mkdirSync(dir,{recursive:true})
  const imagePath=join(dir,'output.png'), bytes=Buffer.from([137,80,78,71,0,255,10])
  writeFileSync(imagePath,bytes,{mode:0o600})
  writeFileSync(statePath,JSON.stringify({threads:{'thread-1':{id:'thread-1',ephemeral:false,path:join(cwd,'thread.jsonl'),cwd,imagePath}}}))
  const server=await startFakeSocketServer({socketPath,fakePath:fake,statePath})
  t.after(()=>server.close())
  const resp=await fetch(daemon.baseUrl+'/api/runtimes/codex',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({name:'artist',cwd,socket_path:socketPath,thread_id:'thread-1'})})
  assert.ok(resp.ok)
  const status=()=>fetch(daemon.baseUrl+'/api/status').then(r=>r.json())
  assert.ok(await waitForAsync(async()=>!!(await status()).last_poll_at,5000))
  for (const [idx,mode] of ['both','events','final','retry'].entries()) {
    if(idx===1)telegram.documentResponses.push(429)
    if(idx===2)telegram.documentResponses.push(500)
    telegram.push({update_id:idx+1,message:{message_id:idx+1,date:Math.floor(Date.now()/1000),
      from:{id:12345},chat:{id:12345,type:'private'},text:'to artist: generate-'+mode}})
    assert.ok(await waitForAsync(async()=>{const s=await status();return s.replies_total+s.replies_failed_total===idx+1},10_000))
  }
  const s=await status()
  assert.equal(s.files_accepted_total,3)
  assert.equal(s.files_rejected_total,0)
  assert.equal(s.codex_image_failure_turns_total,1)
  assert.equal(s.files_unknown_total,1)
  assert.equal(s.replies_total,3)
  assert.equal(s.replies_failed_total,1)
  assert.equal(telegram.documents.length,5,'retry only confirmed throttle, not unknown 500')
  for(const data of telegram.documents)assert.deepEqual(data,bytes)
  assert.ok(telegram.sent().some(m=>m.text.includes('附件未全部确认')))

  // HTTP success with a mismatched Telegram receipt is not delivery.
  telegram.textReceipts.edit.push({message_id:9999,chat:{id:12345}})
  const result=await fetch(daemon.baseUrl+'/api/runtimes/active/artist/deliver',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({content:'edit mismatch'})})
  assert.equal(result.status,502)
  assert.equal(telegram.sent().filter(m=>m.text.includes('echo:edit mismatch')).length,1)
  const before=telegram.sendAttempts()
  telegram.textReceipts.send.push({message_id:1,chat:{id:12345}},{message_id:2,chat:{id:12346}})
  const multipart=await fetch(daemon.baseUrl+'/api/send',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({channel:'artist',target:'12345',text:'x'.repeat(5000)})})
  assert.equal(multipart.status,502)
  assert.equal(telegram.sendAttempts()-before,2)

  const failed=await fetch(daemon.baseUrl+'/api/runtimes/active/artist/deliver',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({content:'synthetic-runtime-refusal'})})
  assert.equal(failed.status,502)
  telegram.push({update_id:5,message:{message_id:5,date:Math.floor(Date.now()/1000),
    from:{id:12345},chat:{id:12345,type:'private'},text:'to artist: synthetic-runtime-refusal'}})
  assert.ok(await waitFor(()=>telegram.sent().filter(m=>m.text.includes('turn failed')).length===2,5000))
  assert.doesNotMatch(await failed.text()+JSON.stringify(telegram.sent())+readFileSync(join(cwd,'channel.log'),'utf8'),/fixture-upstream-private/)
})

test('Telegram routes an owner message through a persistent Codex target', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'ka-telegram-codex-'))
  const telegram = await startMockTelegram()
  const socketPath = join(workspace, 'app-server.sock')
  const statePath = join(workspace, 'fake-state.json')
  writeFileSync(statePath, JSON.stringify({ threads: { 'thread-1': { id: 'thread-1', ephemeral: false, path: '/tmp/thread-1.jsonl', cwd: workspace } } }))
  const appServer = await startFakeSocketServer({ socketPath, fakePath: fake, statePath })
  const daemon = await startDaemon({
    captureFixture: process.env.KA_TEST_TURN_ROOT,
    apiRoot: telegram.url,
  })
  try {
    const registered = await fetch(`${daemon.baseUrl}/api/runtimes/codex`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'codex-main', cwd: workspace, socket_path: socketPath, thread_id: 'thread-1', model: 'synthetic-codex' }),
    })
    assert.equal(registered.ok, true, await registered.text())
    const online = await waitForAsync(async () => {
      const status = await fetch(`${daemon.baseUrl}/api/status`).then(response => response.json())
      return Boolean(status.last_poll_at) && status.runtime_targets?.some((target: any) => target.name === 'codex-main' && target.alive)
    }, 5_000)
    assert.equal(online, true)
    const modelStatus = await fetch(`${daemon.baseUrl}/api/status`).then(response => response.json())
    assert.equal(modelStatus.runtime_targets.find((target: any) => target.name === 'codex-main').configured_model, undefined)
    assert.equal(modelStatus.runtime_targets.find((target: any) => target.name === 'codex-main').observed_model, 'fake')
    await assert.rejects(connectClient(daemon.baseUrl, 'codex-main'), /409|conflict|already owned/i)

    const scheduled = await fetch(`${daemon.baseUrl}/api/runtimes/codex/codex-main/deliver`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '/daily-brief\nKA_CRON_WELLNESS=partial\nKA_CRON_SYSTEM=系统运行：未核验。' }),
    })
    assert.equal(scheduled.ok, true, await scheduled.text())
    const brief = telegram.sent().find(message => message.text.includes('行动：今日无待办'))?.text ?? ''
    assert.match(brief, /系统运行：未核验。$/)
    assert.equal(brief.match(/系统运行/g)?.length, 1)
    assert.doesNotMatch(brief, /模拟值/)
    const incomplete = await fetch(`${daemon.baseUrl}/api/runtimes/active/codex-main/deliver`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '/daily-brief\nKA_CRON_WELLNESS=failed' }),
    })
    assert.equal(incomplete.ok, false)
    assert.ok(!telegram.sent().some(m => m.text.includes('receipt only')))

    const push = (id: number, text: string) => telegram.push({
      update_id: id,
      message: { message_id: id, date: Math.floor(Date.now() / 1000), from: { id: 12345 }, chat: { id: 12345, type:'private' }, text },
    })
    push(1, 'to codex-main: hello')
    const replied = await waitFor(() => telegram.sent().some(message => message.text.includes('echo:hello')), 5_000)
    const log = (() => { try { return readFileSync(join(daemon.dataDir, 'channel.log'), 'utf8') } catch { return '' } })()
    assert.equal(replied, true, `sent=${JSON.stringify(telegram.sent())}\nlog=${log}`)
    assert.equal(telegram.sent().filter(message => message.text.includes('echo:hello')).length, 1)
    if (process.env.KA_TEST_TURN_ROOT) {
      const raw = join(daemon.dataDir, 'memory/raw')
      assert.ok(await waitFor(() => existsSync(raw) && readdirSync(raw).some(f => f.endsWith('.md')), 5000))
      const files = readdirSync(raw).filter(name => name.endsWith('.md'))
      assert.equal(files.length, 1, 'only the user turn, not the scheduled prompt')
      const captured = readFileSync(join(raw, files[0]), 'utf8')
      assert.match(captured, /source: codex/)
      assert.match(captured, /echo:hello/)
    }
    const routed = JSON.parse(readFileSync(statePath, 'utf8')).requests.filter((r: any) => r.method === 'turn/start')
    assert.equal(routed.length, 3) // complete brief, rejected receipt, owner message
    assert.equal(telegram.sent().filter(message => message.text.includes('行动：今日无待办')).length, 1)
    assert.ok(routed.every((r: any) => r.params.threadId === 'thread-1' && !Object.hasOwn(r.params, 'model')))
    assert.ok(telegram.sent().some(message =>
      message.text === '**[#1-codex-main]**\n\necho:hello',
    ), `channel prefix must be a separate paragraph: ${JSON.stringify(telegram.sent())}`)

    // Real HTTP failures, real channel + real App Server bridge; only remote
    // services are synthetic. Unknown placeholder outcome must not lose body.
    for (const accepted of [false, true]) {
      const attempts = telegram.sendAttempts()
      const before = JSON.parse(readFileSync(statePath, 'utf8')).requests.filter((r: any) => r.method === 'turn/start').length
      telegram.failNextSends(1, accepted)
      const content = `placeholder-loss-${accepted}`
      const response = await fetch(`${daemon.baseUrl}/api/runtimes/codex/codex-main/deliver`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content }),
      })
      assert.equal(response.ok, true)
      assert.equal(await waitFor(() => telegram.sent().some(m => m.text.includes(`echo:${content}`)), 5_000), true)
      assert.equal(telegram.sent().filter(m => m.text.includes(`echo:${content}`)).length, 1)
      assert.equal(telegram.sendAttempts() - attempts, 2, 'one placeholder and one body, no retries')
      assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).requests.filter((r: any) => r.method === 'turn/start').length - before, 1)
    }

    // Both sends lost: retain final, no automatic body replay or model retry.
    const attempts = telegram.sendAttempts()
    telegram.failNextSends(2, true)
    const ambiguous = await fetch(`${daemon.baseUrl}/api/runtimes/codex/codex-main/deliver`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'body-ack-lost' }),
    })
    assert.equal(ambiguous.status, 502)
    assert.deepEqual(await ambiguous.json(), { ok: false, name: 'codex-main', delivery: 'unconfirmed', automatic_replay: false })
    const undelivered = join(daemon.dataDir, 'undelivered')
    assert.equal(await waitFor(() => existsSync(undelivered) && readdirSync(undelivered).length > 0, 5_000), true)
    assert.equal(telegram.sendAttempts() - attempts, 2)
    assert.equal(telegram.sent().filter(m => m.text.includes('echo:body-ack-lost')).length, 1)

    telegram.failNextSends(2, false)
    const missing = await fetch(`${daemon.baseUrl}/api/runtimes/active/codex-main/deliver`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'body-not-sent' }),
    })
    assert.equal(missing.status, 502)
    assert.equal((await missing.json()).delivery, 'unconfirmed')
    assert.equal(telegram.sendAttempts() - attempts, 4)
    assert.equal(telegram.sent().some(m => m.text.includes('body-not-sent')), false)
    assert.equal(readdirSync(undelivered).length, 2)
    for (const content of ['complete-without-text', 'fail-without-text']) {
      const incomplete = await fetch(`${daemon.baseUrl}/api/runtimes/active/codex-main/deliver`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content }),
      })
      assert.equal(incomplete.status, 502)
      assert.equal((await incomplete.json()).delivery, 'incomplete')
    }

    const longBody = 'x'.repeat(5_000)
    const beforeLongReply = telegram.sent().length
    const longScheduled = await fetch(`${daemon.baseUrl}/api/runtimes/codex/codex-main/deliver`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: longBody }),
    })
    assert.equal(longScheduled.ok, true, await longScheduled.text())
    assert.equal(await waitFor(() => telegram.sent().length >= beforeLongReply + 2, 5_000), true)
    assert.equal(
      telegram.sent().slice(beforeLongReply).map(message => message.text).join(''),
      `**[#1-codex-main]**\n\necho:${longBody}`,
      'a long streamed reply must be split without losing whitespace or content',
    )

    telegram.push({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(Date.now() / 1000),
        from: { id: 12345 },
        chat: { id: 12345 },
        caption: 'to codex-main: inspect-image',
        photo: [{ file_id: 'image-large', file_unique_id: 'codex-image' }],
      },
    })
    const imageDelivered = await waitFor(() => telegram.sent().some(message =>
      message.text.includes('echo:inspect-image') && message.text.includes('Local attachment path:') && message.text.includes('|localImage:') && message.text.includes('codex-image.jpg'),
    ), 5_000)
    assert.equal(imageDelivered, true, `image input not delivered: ${JSON.stringify(telegram.sent())}`)

    const pdfBytes=Buffer.from('%PDF-1.7\n%binary\0\xff\n%%EOF','latin1')
    telegram.setDownloadBytes(pdfBytes)
    telegram.push({
      update_id: 3,
      message: {
        message_id: 3,
        date: Math.floor(Date.now() / 1000),
        from: { id: 12345 },
        chat: { id: 12345 },
        caption: 'to codex-main: inspect-document',
        document: { file_id: 'document-1', file_unique_id: 'codex-document', file_name: 'report.pdf' },
      },
    })
    const documentDelivered = await waitFor(() => telegram.sent().some(message =>
      message.text.includes('echo:inspect-document') &&
      message.text.includes('Local attachment path:') && message.text.includes('report.pdf'),
    ), 5_000)
    assert.equal(documentDelivered, true, `document path not delivered: ${JSON.stringify(telegram.sent())}`)
    const docInput=JSON.parse(readFileSync(statePath,'utf8')).requests.filter((q:any)=>q.method==='turn/start').at(-1).params.input
    assert.equal(docInput.length,1)
    const pdfPath=docInput[0].text.split('Local attachment path: ')[1]
    assert.ok(pdfPath.startsWith(join(workspace,'.telegram-attachments/codex-main/in-')))
    assert.deepEqual(readFileSync(pdfPath),pdfBytes)

    push(4, 'to codex-main: approve-me')
    assert.equal(await waitFor(() => telegram.sent().some(message => message.text.includes('requests approval 1')), 5_000), true)
    push(5, 'to codex-main: /approve 1')
    const approved = await waitFor(() => telegram.sent().some(message => message.text.includes('echo:approve-me')), 5_000)
    const approvalLog = (() => { try { return readFileSync(join(daemon.dataDir, 'channel.log'), 'utf8') } catch { return '' } })()
    assert.equal(approved, true, `sent=${JSON.stringify(telegram.sent())}\nlog=${approvalLog}`)

    push(6, 'to codex-main: wait-for-interrupt')
    assert.equal(await waitFor(() => {
      try {
        const state = JSON.parse(readFileSync(statePath, 'utf8'))
        const request = state.requests.filter((r: any) => r.method === 'turn/start').at(-1)
        const turn = state.threads['thread-1'].turns.at(-1)
        const { bindings } = JSON.parse(readFileSync(join(daemon.dataDir, 'bindings.json'), 'utf8'))
        return request?.params.input.some((item: any) => item.text === 'wait-for-interrupt') &&
          turn?.status === 'inProgress' && Object.values(bindings).some((b: any) =>
            b.channelName === 'codex-main' && b.activeTurnId === turn.id)
      } catch { return false } // the fake server may be persisting its next snapshot
    }, 5_000), true, 'the interrupt fixture must have an active bound turn before /stop')
    push(7, 'to codex-main: should-be-cleared')
    push(8, 'to codex-main: /queue')
    assert.ok(await waitFor(() => telegram.sent().some(m => m.text.includes('1. should-be-cleared')), 5000))
    push(9, 'to codex-main: /clear 1')
    assert.ok(await waitFor(() => telegram.sent().some(m => m.text.includes('已移除序号为 1')), 5000))
    push(10, 'to codex-main: after-correction')
    push(11, 'to codex-main: /interrupt corrected')
    assert.ok(await waitFor(() => telegram.sent().some(m => m.text.includes('echo:after-correction')), 5000))
    const turns=()=>JSON.parse(readFileSync(statePath,'utf8')).requests.filter((r:any)=>r.method==='turn/start').map((r:any)=>r.params.input[0].text)
    assert.deepEqual(turns().slice(-3),['wait-for-interrupt','corrected','after-correction'])
    assert.ok(!turns().includes('should-be-cleared'))
    push(12, 'to codex-main: wait-for-interrupt')
    const binding = () => {
      const {bindings} = JSON.parse(readFileSync(join(daemon.dataDir, 'bindings.json'), 'utf8'))
      return Object.values(bindings).find((b: any) => b.channelName === 'codex-main') as {activeTurnId?:string} | undefined
    }
    assert.ok(await waitFor(() => {
      try {
        const state = JSON.parse(readFileSync(statePath, 'utf8'))
        const latest = state.requests.filter((r:any) => r.method === 'turn/start').at(-1)
        const turn = state.threads['thread-1'].turns.at(-1)
        return latest.params.input[0].text === 'wait-for-interrupt' &&
          turn.status === 'inProgress' && binding()?.activeTurnId === turn.id
      } catch { return false } // wait for both the fake's snapshot and the binding
    },5000))
    push(13, 'to codex-main: /stop')
    assert.equal(await waitFor(() => telegram.sent().some(message => message.text.includes('Interrupt requested.')), 5_000), true)
    // The notification only confirms the request. Don't tear down the socket
    // while the interrupt RPC and its turn/completed notification are in flight.
    assert.ok(await waitFor(() => {
      const current = binding()
      return !!current && !current.activeTurnId
    },5000), 'the interrupted turn must be released before shutdown')
  } finally {
    await daemon.stop()
    await appServer.close()
    await telegram.close()
  }
})
