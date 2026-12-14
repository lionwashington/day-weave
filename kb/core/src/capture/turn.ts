import { existsSync, lstatSync } from 'node:fs'
import { link, mkdir, open, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { isCaptureChannelAllowed, loadConfig } from '../config.js'
import { parseFrontmatter, serializeWithFrontmatter } from '../knowledge-store/markdown.js'
import { atomicUpdateText, textHash } from './atomic-update.js'

export const validMate = (s: string) => /^[a-zA-Z0-9_-]{1,64}$/.test(s)
export function capturePolicy() {
  const base = process.env.KA_HOME || join(homedir(), '.knowledge-assistant')
  const dir = process.env.KA_CONFIG_DIR || join(base, 'config')
  const config = loadConfig(process.env.KA_CONFIG || undefined)
  const state = process.env.KA_STATE_DIR || config.state_dir
  const disabled = existsSync(join(dir, 'kb-disabled'))
  const paused = existsSync(join(state, 'paused')) || existsSync(join(config.state_dir, 'paused'))
  const names = config.channels.capture
  const mates = names.every(validMate) ? [...new Set(names)] : []
  const mode = config.distiller.source ?? 'auto'
  const executor = process.env.KA_DISTILL_RUNTIME || config.distiller.runtime
  const turns = mode === 'turns' || (mode === 'auto' && executor === 'codex')
  const enabled = !disabled && !paused && mates.length > 0
  return { config, state, disabled, paused, mates, enabled, turns, executor, raw: join(config.knowledge_base_path, 'raw') }
}

type Turn = {
  mate: string
  source: 'codex' | 'antigravity'
  session: string
  turn: string
  user: string
  assistant: string
  hook?: { start: number; end: number; bytes: number; timestamp: string; body: string }
}

export const turnId = (mate: string, source: string, session: string, turn: string) =>
  textHash(JSON.stringify([mate, source, session, turn]))

// Publish a fully written file exactly once, including when the App Server and
// Stop hook race. No subprocess, synchronous advisory lock or transcript scan
// in a channel's event loop. Existing captures are never truncated.
async function publish(dir: string, file: string, text: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw new Error('unsafe raw directory')
  const temp = join(dir, '.turn-' + randomUUID())
  const fd = await open(temp, 'wx', 0o600)
  try {
    await fd.writeFile(text)
    await fd.sync()
    try { await link(temp, join(dir, file)) }
    catch (err: any) {
      if (err.code !== 'EEXIST' || !lstatSync(join(dir, file)).isFile()) throw err
      return false
    }
    const parent = await open(dir, 'r')
    try { await parent.sync() } finally { await parent.close() }
    return true
  } finally {
    await fd.close()
    await unlink(temp)
  }
}

export async function recordTurn(t: Turn) {
  const p = capturePolicy()
  if (!p.enabled || !isCaptureChannelAllowed(t.mate, p.config)) return 'excluded'
  if (!['antigravity', 'codex'].includes(t.source) || !t.turn || !t.session ||
      !t.user.trim() || !t.assistant.trim()) return 'incomplete'
  const id = turnId(t.mate, t.source, t.session, t.turn)
  const file = 'turn-' + t.mate + '-' + id + '.md'
  const body = (t.hook?.body ?? '## User\n\n' + t.user + '\n\n## Assistant\n\n' + t.assistant).trim()
  const metadata = {
    mate: t.mate, runtime_session_id: t.session, turn_id: t.turn,
    ...(t.source === 'codex' && { codex_session_id: t.session, codex_turn_id: t.turn }),
    ...(t.hook && { rollout_start_offset: t.hook.start, rollout_end_offset: t.hook.end, rollout_bytes_read: t.hook.bytes }),
  }
  const header = {
    id, source: t.source, session_id: t.session + ':' + t.turn,
    timestamp: t.hook?.timestamp || new Date().toISOString(), metadata,
    distilled: false, distilled_message_count: 0, content_hash: textHash(body), topics: [],
  }
  if (await publish(p.raw, file, serializeWithFrontmatter(header, body))) return 'saved'
  // Only a second native Stop may extend its own earlier prefix. A second
  // observer (plain Channel final vs richer hook) is never a continuation.
  if (t.hook) {
    const changed = atomicUpdateText(join(p.raw, file), raw => {
      if (!raw) throw new Error('missing turn')
      const { data, content } = parseFrontmatter(raw)
      const prior = (data.metadata as Record<string, unknown>)?.rollout_end_offset
      if (data.id !== id || data.source !== t.source) throw new Error('turn identity mismatch')
      if (typeof prior !== 'number' || prior >= t.hook!.end || !body.startsWith(content.trim() + '\n\n## ')) return null
      return serializeWithFrontmatter({ ...data, metadata, content_hash: textHash(body), distilled: false }, body)
    })
    if (changed) return 'extended'
  }
  return 'duplicate'
}
