import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { capturePolicy } from './turn.js'
import { scanTurns } from './turn-plan.js'
export { recordTurn } from './turn.js'

function main([cmd, ...args]: string[]) {
  if (cmd === 'source' && !args.length) {
    const policy = capturePolicy()
    if (policy.disabled || policy.paused || (policy.turns && !policy.enabled)) throw new Error('disabled')
    console.log(policy.turns ? 'turns' : 'legacy')
    return
  }
  const plan = cmd === 'plan' && args.length === 1 && args[0]
  if (!plan && (!['status','doctor'].includes(cmd) || (args.length && args.join(' ') !== '--json'))) throw new Error('invalid options')
  const r = scanTurns(plan ? resolve(plan) : undefined)
  if (plan || args[0] === '--json') console.log(JSON.stringify(r))
  else {
    console.log('capture: %s, source=%s, executor=%s, pending=%d, deferred=%d, acknowledged=%d/%d', r.mode, r.source, r.executor, r.pending, r.deferred, r.acknowledged, r.total)
    console.log('  policy: %s, legacy overlap: %s', r.capture_key, r.capture_compat)
    for (const m of r.mates) console.log('  %s: %s last=%s codex=%d antigravity=%d pending=%d',
      m.name, m.health, m.last_capture ?? 'never', m.codex, m.antigravity, m.pending)
    if (r.warnings.length) console.log('  check: ' + r.warnings.join(', ') + ' (age alone does not prove missed turns)')
  }
  if (cmd === 'doctor' && r.warnings.length) process.exitCode = 1
}

function invokedDirectly() {
  try { return !!process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url) }
  catch { return false } // node -e and embedded clients may have no script path
}
if (invokedDirectly()) {
  try { main(process.argv.slice(2)) }
  catch { console.error('KB capture unavailable; check policy, pause marker and private data integrity'); process.exitCode = 2 }
}
