import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs'
import { larkOriginal } from '../original.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ownerMsg, startDaemon, startMockWebhook, waitFor } from './harness.ts'
import { startFakeSocketServer } from '../../../tests/codex-app-server/fake-socket-server.mjs'

const fake = fileURLToPath(new URL('../../../tests/codex-app-server/fake-app-server.mjs', import.meta.url))

async function registerFake(daemon: { baseUrl: string }, workspace: string, name: string, imagePath?:string) {
  const socketPath = join(workspace, 'app-server.sock')
  const statePath = join(workspace, 'fake-state.json')
  writeFileSync(statePath, JSON.stringify({ threads: { 'thread-1': { id: 'thread-1', ephemeral: false, path: '/tmp/thread-1.jsonl', cwd: workspace, imagePath } } }))
  const server = await startFakeSocketServer({ socketPath, fakePath: fake, statePath })
  const response = await fetch(`${daemon.baseUrl}/api/runtimes/codex`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, cwd: workspace, socket_path: socketPath, thread_id: 'thread-1', model: 'synthetic-codex' }),
  })
  assert.equal(response.ok, true, await response.text())
  const status = await fetch(`${daemon.baseUrl}/api/status`).then(response => response.json())
  assert.equal(status.runtime_targets.find((target: any) => target.name === name).configured_model, undefined)
  assert.equal(status.runtime_targets.find((target: any) => target.name === name).observed_model, 'fake')
  return server
}

async function waitForReady(baseUrl: string): Promise<boolean> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const status = await fetch(`${baseUrl}/api/status`).then(response => response.json())
    if (status.last_poll_at && status.runtime_targets?.some((target: any) => target.name === 'codex-reviewer' && target.alive)) return true
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return false
}

test('Lark uploads the snapshot even when shell startup changes directory', async t => {
  const dir=mkdtempSync(join(tmpdir(),'lark-upload-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const name='example.pdf', bytes=Buffer.from('expected snapshot')
  writeFileSync(join(dir,name),'unrelated file')
  const startup=join(dir,'startup')
  writeFileSync(startup,'if [[ "$0" == ka-lark ]]; then cd -- "$LARK_MOCK_DIR"; fi\n')
  const prior=[process.env.BASH_ENV,process.env.LARK_MOCK_DIR]
  process.env.BASH_ENV=startup
  process.env.LARK_MOCK_DIR=dir
  try{
    const bin=fileURLToPath(new URL('./fake-lark-cli.sh',import.meta.url))
    assert.equal(await larkOriginal(bin,'oc_test',{name,bytes}),'accepted')
    assert.deepEqual(readFileSync(join(dir,'received')),bytes)
  }finally{
    for(const [i,k] of ['BASH_ENV','LARK_MOCK_DIR'].entries()){
      if(prior[i]===undefined)delete process.env[k]
      else process.env[k]=prior[i]
    }
  }
})

test('Lark bot receives the image-only original when CardKit is unavailable', async t => {
  const webhook = await startMockWebhook()
  t.after(()=>webhook.close())
  const daemon = await startDaemon({webhookUrl:webhook.url, cardKitFail:true})
  t.after(()=>daemon.stop())
  const folder=join(daemon.dataDir,'codex-fixture/generated_images/thread-1')
  mkdirSync(folder,{recursive:true})
  const path=join(folder,"binary sample.png")
  const bytes=Buffer.from([137,80,78,71,0,255])
  writeFileSync(path,bytes,{mode:0o600})
  const server=await registerFake(daemon,daemon.dataDir,'codex-reviewer',path)
  t.after(()=>server.close())
  assert.ok(await waitForReady(daemon.baseUrl))
  daemon.pushMessages('oc_test',[ownerMsg({mid:'om_gen',text:'to codex-reviewer: generate-retry-final',createTime:'2030-01-01 00:02'})])
  const result=join(daemon.mockDir,'received')
  assert.ok(await waitFor(()=>existsSync(result) && webhook.sent().some(m=>m.text.includes('1 个原件')),12_000))
  assert.deepEqual(readFileSync(result),bytes)
  const status=await fetch(daemon.baseUrl+'/api/status').then(r=>r.json())
  assert.equal(status.files_accepted_total,1)
  assert.equal(status.files_rejected_total,0)
  assert.equal(status.codex_image_failure_turns_total,1)
  assert.equal(status.replies_failed_total,0)
})

test('Lark routes a configured group through the shared Codex runtime bridge', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'ka-lark-codex-'))
  const webhook = await startMockWebhook()
  const daemon = await startDaemon({
    webhookUrl: webhook.url,
    pollIntervalSeconds: 1,
  })
  const appServer = await registerFake(daemon, workspace, 'codex-reviewer')
  try {
    assert.equal(await waitForReady(daemon.baseUrl), true)
    daemon.pushMessages('oc_test', [ownerMsg({
      mid: 'codex-1',
      text: 'to codex-reviewer: hello-lark',
      createTime: '2030-01-01 00:01',
    })])
    assert.equal(await waitFor(() => daemon.apiCalls().includes('/settings'), 5_000), true)
    const calls = daemon.apiCalls()
    const turns = JSON.parse(readFileSync(join(workspace, 'fake-state.json'), 'utf8')).requests.filter((r: any) => r.method === 'turn/start')
    assert.equal(turns.length, 1)
    assert.equal(turns[0].params.threadId, 'thread-1')
    assert.equal(Object.hasOwn(turns[0].params, 'model'), false)
    assert.match(calls, /POST\t\/open-apis\/cardkit\/v1\/cards/)
    assert.match(calls, /POST\t\/open-apis\/im\/v1\/messages/)
    assert.match(calls, /PUT\t\/open-apis\/cardkit\/v1\/cards\/card-1\/elements\/content\/content/)
    assert.match(calls, /PATCH\t\/open-apis\/cardkit\/v1\/cards\/card-1\/settings/)
    assert.ok(calls.includes('**[#1-codex-reviewer]**\\n\\necho:hello-lark'),
      `channel prefix must be a separate CardKit paragraph: ${calls}`)
  } finally {
    await daemon.stop()
    await appServer.close()
    await webhook.close()
  }
})

test('Lark falls back to final webhook delivery when CardKit is unavailable', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'ka-lark-codex-fallback-'))
  const webhook = await startMockWebhook()
  const daemon = await startDaemon({
    webhookUrl: webhook.url,
    pollIntervalSeconds: 0.05,
    cardKitFail: true,
  })
  const appServer = await registerFake(daemon, workspace, 'codex-reviewer')
  try {
    assert.equal(await waitForReady(daemon.baseUrl), true)
    daemon.pushMessages('oc_test', [ownerMsg({
      mid: 'om_fallback',
      text: 'to codex-reviewer: fallback-check',
      createTime: '2030-01-01 00:02',
    })])
    const delivered = await waitFor(() => webhook.sent().some(message => message.text.includes('echo:fallback-check')), 10_000)
    assert.equal(delivered, true, `sent=${JSON.stringify(webhook.sent())}\napi=${daemon.apiCalls()}`)
    assert.match(daemon.apiCalls(), /POST\t\/open-apis\/cardkit\/v1\/cards/)
    assert.equal(webhook.sent().length, 1, 'a short turn needs only its final answer')
    const scheduled = await fetch(`${daemon.baseUrl}/api/runtimes/active/codex-reviewer/deliver`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({content:'/daily-brief\nKA_CRON_WELLNESS=partial\nKA_CRON_SYSTEM=系统运行：未核验。'}),
    })
    assert.equal(scheduled.ok, true, await scheduled.text())
    const body = webhook.sent().at(-1)?.text ?? ''
    assert.match(body, /系统运行：未核验。$/)
    assert.equal(body.match(/系统运行/g)?.length, 1)
    assert.doesNotMatch(body, /模拟值/)
  } finally {
    await daemon.stop()
    await appServer.close()
    await webhook.close()
  }
})

test('a silent owner turn gets text progress after CardKit denial, then one interruption result', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'ka-lark-progress-'))
  const webhook = await startMockWebhook()
  const daemon = await startDaemon({ webhookUrl: webhook.url, cardKitFail: true })
  const appServer = await registerFake(daemon, workspace, 'codex-reviewer')
  try {
    assert.ok(await waitForReady(daemon.baseUrl))
    daemon.pushMessages('oc_test', [ownerMsg({
      mid: 'om_silent', text: 'to codex-reviewer: wait-for-interrupt', createTime: '2030-01-01 00:01',
    })])
    assert.ok(await waitFor(() => webhook.sent().length > 0, 10_000), 'missing progress before any delta')
    assert.deepEqual(webhook.sent(), [{ text: '**[#1-codex-reviewer]**\n\n已收到，正在处理。' }])
    daemon.pushMessages('oc_test', [ownerMsg({
      mid: 'om_interrupt', text: 'to codex-reviewer: /stop', createTime: '2030-01-01 00:02',
    })])
    assert.ok(await waitFor(() => webhook.sent().some(m => m.text.includes('Codex turn interrupted.'))))
    assert.equal(webhook.sent().filter(m => m.text.includes('Codex turn interrupted.')).length, 1)
  } finally {
    await daemon.stop()
    await appServer.close()
    await webhook.close()
  }
})

test('Lark falls back to the webhook when an established CardKit stream cannot update', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'ka-lark-codex-update-fallback-'))
  const webhook = await startMockWebhook()
  const daemon = await startDaemon({
    webhookUrl: webhook.url,
    pollIntervalSeconds: 0.05,
    cardKitUpdateFail: true,
  })
  const appServer = await registerFake(daemon, workspace, 'codex-reviewer')
  try {
    assert.equal(await waitForReady(daemon.baseUrl), true)
    daemon.pushMessages('oc_test', [ownerMsg({
      mid: 'om_update_fallback',
      text: 'to codex-reviewer: update-fallback',
      createTime: '2030-01-01 00:03',
    })])
    const delivered = await waitFor(() => webhook.sent().some(message => message.text.includes('echo:update-fallback')), 10_000)
    assert.equal(delivered, true, `sent=${JSON.stringify(webhook.sent())}\napi=${daemon.apiCalls()}`)
    assert.match(daemon.apiCalls(), /PUT\t\/open-apis\/cardkit\/v1\/cards\/card-1\/elements\/content\/content/)
  } finally {
    await daemon.stop()
    await appServer.close()
    await webhook.close()
  }
})

test('Lark closes Codex streams that complete or fail without an agent text delta', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'ka-lark-codex-empty-'))
  const webhook = await startMockWebhook()
  const daemon = await startDaemon({ webhookUrl: webhook.url, pollIntervalSeconds: 0.05 })
  const appServer = await registerFake(daemon, workspace, 'codex-reviewer')
  try {
    assert.equal(await waitForReady(daemon.baseUrl), true)
    daemon.pushMessages('oc_test', [ownerMsg({
      mid: 'om_empty',
      text: 'to codex-reviewer: complete-without-text',
      createTime: '2030-01-01 00:04',
    })])
    const closed = await waitFor(() =>
      daemon.apiCalls().includes('Codex completed without a text response.') &&
      daemon.apiCalls().includes('/settings'), 10_000)
    assert.equal(closed, true, daemon.apiCalls())

    daemon.pushMessages('oc_test', [ownerMsg({
      mid: 'om_failed_empty',
      text: 'to codex-reviewer: fail-without-text',
      createTime: '2030-01-01 00:05',
    })])
    const failedClosed = await waitFor(() =>
      daemon.apiCalls().includes('Codex turn failed without a text response.') &&
      daemon.apiCalls().split('\n').filter(line => line.includes('/settings')).length >= 2, 10_000)
    assert.equal(failedClosed, true, daemon.apiCalls())
  } finally {
    await daemon.stop()
    await appServer.close()
    await webhook.close()
  }
})

test('Lark routes Codex approvals, images, and interrupt controls end to end', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'ka-lark-codex-controls-'))
  const webhook = await startMockWebhook()
  const daemon = await startDaemon({ webhookUrl: webhook.url, pollIntervalSeconds: 0.05 })
  const appServer = await registerFake(daemon, workspace, 'codex-reviewer')
  try {
    assert.equal(await waitForReady(daemon.baseUrl), true)

    daemon.pushMessages('oc_test', [ownerMsg({
      mid: 'om_approval', text: 'to codex-reviewer: approve-me', createTime: '2030-01-01 00:05',
    })])
    assert.equal(await waitFor(() => webhook.sent().some(message => message.text.includes('requests approval 1')), 10_000), true)
    daemon.pushMessages('oc_test', [ownerMsg({
      mid: 'om_approve', text: 'to codex-reviewer: /approve 1', createTime: '2030-01-01 00:06',
    })])
    assert.equal(await waitFor(() => daemon.apiCalls().includes('echo:approve-me'), 10_000), true)

    daemon.pushMessages('oc_test', [{
      message_id: 'om_image',
      message_position: '3',
      create_time: '2030-01-01 00:07',
      sender: { id: 'ou_test_self', sender_type: 'user', name: 'Owner' },
      msg_type: 'image',
      content: '[Image: img_codex_test]',
    }])
    assert.equal(await waitFor(() =>
      daemon.apiCalls().includes('echo:[image]|localImage:') && daemon.apiCalls().includes('om_image'), 10_000), true)

    daemon.pushMessages('oc_test', [ownerMsg({
      mid: 'om_wait', text: 'to codex-reviewer: wait-for-interrupt', createTime: '2030-01-01 00:08',
    })])
    assert.equal(await waitFor(() => daemon.apiCalls().split('\n').filter(line => line.includes('/messages')).length >= 3, 10_000), true)
    const history:ReturnType<typeof ownerMsg>[]=[]
    const send = (minute:string,body:string) => {
      history.unshift(ownerMsg({
        mid:'om_control_'+minute, text:'to codex-reviewer: '+body, createTime:'2030-01-01 00:'+minute,
      }))
      daemon.pushMessages('oc_test',history)
    }
    const seen = (text:string) => webhook.sent().some(m=>m.text.includes(text))
    send('09','wrong-task')
    send('10','/queue 1')
    assert.ok(await waitFor(()=>seen('\nwrong-task'),8000))
    send('11','/clear 1')
    assert.ok(await waitFor(()=>seen('已移除序号为 1'),8000))
    send('12','/stop')
    assert.equal(await waitFor(() => webhook.sent().some(message => message.text.includes('Interrupt requested.')), 10_000), true)
    assert.equal(await waitFor(() => daemon.apiCalls().includes('Codex turn interrupted.'), 10_000), true)
  } finally {
    await daemon.stop()
    await appServer.close()
    await webhook.close()
  }
})
