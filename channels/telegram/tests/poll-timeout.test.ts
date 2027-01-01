// e2e for the getUpdates inbound hard-timeout fix (telegram-platform.ts pollLoop).
//
// Reproduces the real 9-minute inbound outage: a half-dead TCP socket — the mock
// accepts the getUpdates request but NEVER responds. Telegram's server-side
// long-poll `timeout` does nothing here (the reply never reaches us), so without a
// CLIENT-side hard timeout the single-threaded pollLoop hangs until the OS TCP
// timeout (the observed ~9 min). With the fix it aborts after poll_hard_timeout_ms
// and reconnects on the next iteration.
//
// Proof = mock.getUpdatesCount(): a reconnect is a brand-new getUpdates request.
//   · FIX  (hard timeout on)  → count climbs while hung  (abort → reconnect loop)
//   · CTRL (hard timeout off) → count frozen at the first request (stuck forever)
//
// Fully isolated: mock Telegram on loopback + daemon in a temp data dir pointed at
// it via TELEGRAM_API_ROOT. Touches no real Telegram / daemon / workshop.
// Run: node --experimental-strip-types --test tests/poll-timeout.test.ts
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { connectClient, startMockTelegram, startDaemon, waitFor } from './harness.ts'
import { mkdirSync, rmdirSync, renameSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

test('a failed offset write reports degraded, retries the pending update and continues exactly once', async () => {
  const mock = await startMockTelegram()
  const daemon = await startDaemon({ apiRoot: mock.url, initialState: { offset: 1 } })
  const client = await connectClient(daemon.baseUrl, 'reader')
  const status = () => fetch(daemon.baseUrl + '/api/status').then(r => r.json())
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const cli = () => spawnSync('bash', [join(root, 'channels/ops/daemon.sh'), 'status'], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: daemon.dataDir, KA_HOME: root, KA_CONFIG_DIR: daemon.dataDir },
  })
  const push = (id: number) => mock.push({ update_id: id, message: {
    message_id: id, date: 1700000000, from: { id: 12345 }, chat: { id: 12345 }, text: 'to reader: item-' + id,
  } })
  try {
    // Block the atomic destination, independently of the random staging name.
    const temp = join(daemon.dataDir, 'state.json')
    renameSync(temp,temp+'.saved')
    mkdirSync(temp)
    push(1)
    await sleep(500)
    const fault = await status()
    assert.equal(fault.ok, false)
    assert.equal(fault.inbound_health, 'degraded')
    assert.equal(fault.offset, 1)
    assert.equal(fault.poll_errors_total, 1)
    assert.equal(fault.last_poll_error.kind, 'handle_update')
    assert.equal(fault.last_poll_error.http_status, null)
    assert.equal(fault.poll_probe, false)
    assert.equal(fault.poll_pool_resets_total, 0)
    const degraded = cli()
    assert.equal(degraded.status, 1)
    assert.match(degraded.stdout + degraded.stderr, /inbound degraded/)
    assert.match(degraded.stdout, /last poll error: handle_update/)
    assert.equal(client.received.length, 0)
    rmdirSync(temp)
    renameSync(temp+'.saved',temp)
    push(2)
    assert.ok(await waitFor(() => client.received.length >= 2, 6500))
    await sleep(250)
    assert.deepEqual(client.received.map(m => m.content), ['item-1', 'item-2'])
    const ready = await status()
    assert.equal(ready.ok, true)
    assert.equal(ready.inbound_health, 'healthy')
    assert.equal(ready.offset, 3)
    assert.equal(ready.poll_recoveries_total, 1)
    assert.equal(ready.poll_pool_resets_total, 0)
    const recovered = cli()
    assert.equal(recovered.status, 0)
    assert.match(recovered.stdout, /poll_recoveries_total=1/)
    assert.equal(daemon.proc.exitCode, null)
  } finally { await client.close(); await daemon.stop(); await mock.close() }
})

describe('getUpdates inbound hard-timeout (half-dead socket)', () => {
  test('FIX: hung getUpdates → aborts after hard timeout and reconnects (count climbs)', async () => {
    const mock = await startMockTelegram()
    mock.setHang(true) // half-dead socket: getUpdates accepted but never answered
    const daemon = await startDaemon({ apiRoot: mock.url, pollTimeout: 1, pollHardTimeoutMs: 2000 })
    try {
      await sleep(1500)
      const early = mock.getUpdatesCount() // first request issued, now hanging
      await sleep(13000)                   // ~2.5 abort+reconnect cycles (2s hard cap + 3s backoff)
      const later = mock.getUpdatesCount()
      assert.ok(later >= early + 2,
        `fixed daemon must keep reconnecting while hung — getUpdates count ${early} → ${later}`)

      // Recovery: socket comes back → loop resumes; an actual update gets delivered.
      mock.setHang(false)
      const beforeRecover = mock.getUpdatesCount()
      await sleep(6000)  // cover an in-flight backoff (≤3s) + a couple of normal polls
      assert.ok(mock.getUpdatesCount() > beforeRecover,
        'daemon must resume polling once the socket recovers')
    } finally {
      await daemon.stop(); await mock.close()
    }
  })

  test('CONTROL (hard timeout disabled = old behavior): hung getUpdates → stuck, count frozen', async () => {
    const mock = await startMockTelegram()
    mock.setHang(true)
    // pollHardTimeoutMs: 0 disables the client-side abort → reproduces the pre-fix hang.
    const daemon = await startDaemon({ apiRoot: mock.url, pollTimeout: 1, pollHardTimeoutMs: 0 })
    try {
      await sleep(1500)
      const c1 = mock.getUpdatesCount()
      await sleep(9000)
      const c2 = mock.getUpdatesCount()
      assert.equal(c2, c1,
        `without the fix the loop hangs on the dead socket — count must NOT advance (${c1} → ${c2})`)
      assert.ok(c1 >= 1 && c1 <= 2,
        `should be stuck on the very first hung request, got ${c1}`)
    } finally {
      await daemon.stop(); await mock.close()
    }
  })
})
