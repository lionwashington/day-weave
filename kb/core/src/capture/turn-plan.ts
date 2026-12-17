import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseFrontmatter } from '../knowledge-store/markdown.js'
import { atomicUpdateText, textHash } from './atomic-update.js'
import { capturePolicy, turnId } from './turn.js'
import { createCaptureSnapshot } from './snapshot.js'

type Summary = {
  revision: string; source: 'codex' | 'antigravity'; at: number; done: boolean
}

// Cache only metadata. The Markdown acknowledgement is authoritative, even
// after restoring raw/ on another machine or deleting the entire local cache.
export function scanTurns(planDir?: string) {
  const policy = capturePolicy()
  const { config, raw, mates, state, enabled, disabled, paused } = policy
  const cachePath = join(state, 'capture-index.json')
  let cached: Record<string, Summary> = {}
  if (existsSync(cachePath)) {
    try { cached = JSON.parse(readFileSync(cachePath, 'utf8')) ?? {} } catch { /* rebuild */ }
  }
  const entries: Record<string, Summary> = {}
  const byMate = new Map(mates.map(name => [name, {
    name, codex: 0, antigravity: 0, pending: 0, latest: 0,
  }]))
  const pending: string[] = []
  let inspected = 0
  if (enabled && existsSync(raw)) {
    if (!lstatSync(raw).isDirectory()) throw new Error('unsafe raw directory')
    for (const file of readdirSync(raw)) {
      const key = /^turn-([a-zA-Z0-9_-]{1,64})-([a-f0-9]{64})\.md$/.exec(file)
      if (!key) continue // unassigned legacy raw is never adopted by cwd
      const mate = byMate.get(key[1])
      if (!mate) continue // even a pending mate can have consent revoked
      const path = join(raw, file)
      const st = lstatSync(path, { bigint: true })
      if (!st.isFile()) throw new Error('unsafe capture entry')
      const revision = [st.dev, st.ino, st.size, st.ctimeNs, st.mtimeNs].join(':')
      let item = cached[file]
      if (item?.revision !== revision || item.done !== true || !Number.isFinite(item.at) ||
          !['codex', 'antigravity'].includes(item.source)) {
        inspected++
        const { data, content } = parseFrontmatter(readFileSync(path, 'utf8'))
        const m = data.metadata as Record<string, unknown> | undefined
        const at = Date.parse(String(data.timestamp))
        if ((data.source !== 'codex' && data.source !== 'antigravity') || m?.mate !== mate.name ||
            !Number.isFinite(at) || typeof m.runtime_session_id !== 'string' || typeof m.turn_id !== 'string' ||
            data.id !== key[2] || data.id !== turnId(mate.name, data.source, m.runtime_session_id, m.turn_id) ||
            data.content_hash !== textHash(content.trim()) || typeof data.distilled !== 'boolean' ||
            (data.distilled && data.distilled_content_hash !== data.content_hash)) throw new Error('invalid turn capture')
        item = { revision, source: data.source, at, done: data.distilled }
      }
      entries[file] = item
      mate[item.source]++
      mate.latest = Math.max(mate.latest, item.at)
      if (!item.done) { mate.pending++; pending.push(file) }
    }
  }
  const ageHours = config.kb.distill.stale_hours ?? 24
  const rows = [...byMate.values()].map(({ latest, ...m }) => ({
    ...m, last_capture: latest ? new Date(latest).toISOString() : null,
    health: !enabled ? 'inactive' : !latest ? 'unseen' :
      Date.now() - latest > ageHours * 3600000 ? 'stale' : 'ok',
  }))
  const warnings = rows.filter(m => m.health !== 'ok').map(m => m.name + ':' + m.health)
  if (!mates.length) warnings.push('no-mates')
  if (!policy.turns) warnings.push('legacy-source')
  const limit = config.kb.distill.max_turns ?? (policy.executor === 'codex' ? 96 : 32)
  // inspected is cache work, not a denominator. Include previously verified hits.
  const total = rows.reduce((n, m) => n + m.codex + m.antigravity, 0)
  const report = {
    mode: disabled ? 'disabled' : paused ? 'paused' : enabled ? 'enabled' : 'unconfigured',
    source: policy.turns ? 'turns' : 'legacy', executor: policy.executor,
    capture_key: config.capture_key, capture_compat: config.capture_compat,
    stale_hours: ageHours, mates: rows, warnings, pending: pending.length, inspected,
    total, acknowledged: total - pending.length,
    selected: Math.min(limit, pending.length), deferred: Math.max(0, pending.length - limit),
  }
  if (planDir) {
    if (!enabled) throw new Error('capture disabled or paused')
    mkdirSync(planDir, { recursive: true, mode: 0o700 })
    mkdirSync(state, { recursive: true, mode: 0o700 })
    if (!lstatSync(planDir).isDirectory()) throw new Error('unsafe plan directory')
    const jobs: string[] = []
    pending.sort((a,b) => entries[a].at - entries[b].at || a.localeCompare(b))
    for (const file of pending.slice(0, limit)) {
      const job = join(planDir, jobs.length + '.json')
      const snapshot = createCaptureSnapshot(raw, file, job)
      if (snapshot.source !== entries[file].source || !file.endsWith('-' + snapshot.id + '.md')) throw new Error('turn changed')
      jobs.push(job)
    }
    atomicUpdateText(cachePath, () => JSON.stringify(entries) + '\n')
    atomicUpdateText(join(planDir, 'plan.json'), old => {
      if (old !== null) throw new Error('plan already exists')
      return JSON.stringify({ schema: 1, jobs, deferred: report.deferred, capture: report }) + '\n'
    })
  }
  return report
}
