import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { previewPath } from './copyparty.ts'
import { transfers } from './transfer.ts'
import type { RuntimeTargetMessage } from './targets.ts'
import type { Platform } from './platform.ts'
import { counters } from './counters.ts'

const limit = 28 * 1024 * 1024
const maxFiles = 5
export interface Original { name: string; bytes: Buffer }
export interface Batch { files: Original[]; rejected: number }
export type FileReceipt = 'accepted' | 'unknown' | 'rejected'

function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw Error('attachment rejected')
}

function imageRoot() {
  return resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'generated_images')
}

function imageFormat(bytes: Buffer) {
  if (bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a') return 'png'
  if (bytes.subarray(0,3).toString('hex') === 'ffd8ff') return 'jpg'
  if (bytes.toString('latin1',0,4)==='RIFF' && bytes.toString('latin1',8,12)==='WEBP') return 'webp'
}

// No implicit path extraction from assistant text. Snapshot a bounded regular
// file using one fd; a symlink, device, hard link or moving file is not input.
async function snapshot(path: string, budget: number): Promise<Original> {
  const name = basename(path)
  requireSafe(name.length && Buffer.byteLength(name) <= 240 &&
    !/[\x00-\x1f\x7f\\\u202a-\u202e\u2066-\u2069]/u.test(path) &&
    !/(?:^|\/)(?:\.|secrets?(?:[.\/_-]|$)|credentials?(?:[.\/_-]|$)|id_(?:rsa|ed25519)|auth\.json|local-auth|config-backup\/|private\/)|\.(?:key|pfx|p12|pem|kdbx)$/i.test(name))
  requireSafe(await realpath(path) === path)
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await fd.stat()
    requireSafe(before.isFile() && before.uid === process.getuid?.() && before.nlink === 1 &&
      before.size > 0 && before.size <= budget && (before.mode & 0o022) === 0)
    if (process.platform === 'linux') requireSafe(await realpath('/proc/self/fd/' + fd.fd) === path)
    const bytes = Buffer.alloc(before.size)
    for (let offset = 0; offset < bytes.length;) {
      const got = await fd.read(bytes, offset, bytes.length - offset, offset)
      requireSafe(got.bytesRead)
      offset += got.bytesRead
    }
    const after = await stat(path)
    requireSafe(after.ino === before.ino && after.dev === before.dev && after.size === before.size &&
      after.ctimeMs === before.ctimeMs && after.mtimeMs === before.mtimeMs && await realpath(path) === path)
    return { name, bytes }
  } finally { await fd.close() }
}

export function ownerTurn(platform: string, source: RuntimeTargetMessage) {
  const m = source.meta
  if (m.source || !m.chat_id || !m.message_id) return false
  return platform === 'lark' ? m.lark_verified_owner === 'true'
    : platform === 'telegram' ? m.telegram_owner_dm === 'true'
    : platform === 'whatsapp' && m.chat_id === 'owner'
}

// Owned by one active turn; never shared between mates, even in a shared cwd.
export class TurnFiles {
  private readonly source: RuntimeTargetMessage
  private readonly cwd: string
  private readonly seen = new Map<string, Original>()
  private remaining = limit
  readonly ref = randomUUID()
  private tail: Promise<unknown> = Promise.resolve()
  private pending = 0
  private sealed = false
  private invalidImages = 0
  private failedBatch = 0
  private readonly codexThread?: string

  constructor(source: RuntimeTargetMessage, cwd: string, codexThread?: string) {
    this.source = source
    this.cwd = cwd
    this.codexThread = codexThread
  }

  guide() {
    return 'Channel reply_ref=' + this.ref + '. For requested files only, use reply(chat_id="current",reply_ref=<this value>,files=[...]) without text. Never echo the reference. Use workspace paths.' +
      (this.codexThread ? ' New imageGeneration items are automatic. For resends call reply with the original absolute generated_images path from this thread; generatedImage() alone is not delivery. If reply lacks files use chat_id="current", text="@files:"+JSON.stringify({reply_ref,files}).' : '')
  }

  private async add(path: string) {
    const file = await snapshot(path, limit)
    this.include(file)
  }

  private include(file: Original) {
    const digest = createHash('sha256').update(file.bytes).digest('hex')
    if (!this.seen.has(digest)) {
      requireSafe(this.seen.size < maxFiles && file.bytes.length <= this.remaining)
      this.remaining -= file.bytes.length
      this.seen.set(digest, file)
    }
  }

  inline(mime: unknown, data: unknown) {
    try {
      requireSafe(!this.sealed && typeof data === 'string' && data.length > 0 &&
        data.length <= Math.ceil(limit/3)*4)
      const bytes = Buffer.from(data,'base64')
      requireSafe(bytes.toString('base64') === data)
      const ext = imageFormat(bytes)
      requireSafe(ext && mime === 'image/' + (ext === 'jpg' ? 'jpeg' : ext))
      this.include({name:'image-'+(this.seen.size+1)+'.'+ext,bytes})
    } catch { this.invalidImages++ }
  }

  async stage(chat: string, paths: string[], ref: string) {
    requireSafe(!this.sealed && this.pending < maxFiles && ref === this.ref &&
      (chat === 'current' || chat === this.source.meta.chat_id))
    requireSafe(Array.isArray(paths) && paths.length && paths.length <= maxFiles)
    this.pending++
    const batch = paths.slice()
    const work = this.tail.then(() => this.snapshotBatch(batch)).then(count => {
      this.failedBatch = 0
      return count
    }, err => {
      this.failedBatch = batch.length
      throw err
    }).finally(() => { this.pending-- })
    this.tail = work.catch(() => {})
    return work
  }

  // Publish a whole tool call atomically. ACP may deliver images while the
  // files are being read; never roll back another producer's originals.
  private async snapshotBatch(paths: string[]) {
    const root = await realpath(this.cwd)
    requireSafe(root !== '/' && root !== homedir())
    const next = new Map<string, Original>()
    let size = 0
    for (const p of paths) {
      requireSafe(typeof p === 'string' && p.length && p.length <= 4096)
      const inbox = this.source.attachments?.find(f => f.path === p)
      const projected = inbox && previewPath(inbox)
      const path = isAbsolute(p) ? p : root + '/' + p
      const generated = !projected && path.startsWith(imageRoot() + '/')
      if (generated) {
        // Never discover files from prose or by scanning other sessions.
        requireSafe(this.codexThread && /^[\w-]+$/.test(this.codexThread) &&
          path === join(imageRoot(), this.codexThread, basename(path)) && /\.(png|jpe?g|webp)$/i.test(path))
      } else if (!projected) {
        requireSafe(path.startsWith(root + '/') && !path.slice(root.length + 1).split('/').some(part => !part || part.startsWith('.') ||
          /^(?:private|config-backup|node_modules|local-auth|secrets?|credentials?)(?:$|[-_.])/i.test(part)))
      }
      const file = await snapshot(projected || path, limit)
      if (generated) requireSafe(imageFormat(file.bytes) === file.name.split('.').at(-1)?.toLowerCase().replace('jpeg','jpg'))
      const hash = createHash('sha256').update(file.bytes).digest('hex')
      if (this.seen.has(hash) || next.has(hash)) continue
      size += file.bytes.length
      requireSafe(size <= limit)
      next.set(hash,file)
    }
    for (const [hash,file] of next) if (this.seen.has(hash)) {
      next.delete(hash)
      size -= file.bytes.length
    }
    requireSafe(size <= this.remaining && this.seen.size + next.size <= maxFiles)
    for (const [hash,file] of next) this.seen.set(hash,file)
    this.remaining -= size
    return this.seen.size
  }

  async finish(thread: string, generated: (string | null)[] = []): Promise<Batch> {
    requireSafe(!this.sealed)
    this.sealed = true
    await this.tail
    let rejected = this.invalidImages + this.failedBatch
    const root = resolve(imageRoot(), thread)
    // Missing/revoked paths are separate failures, not a shared file.
    const paths = new Set<string>()
    for (const path of generated) {
      if (!path) { rejected++; continue }
      if (paths.has(path)) continue
      paths.add(path)
      try {
        requireSafe((!this.codexThread || thread === this.codexThread) && /^[\w-]+$/.test(thread) && path && dirname(path) === root &&
          /\.(?:png|jpe?g|webp)$/i.test(path))
        await this.add(path)
      } catch { rejected++ }
    }
    return {files: [...this.seen.values()], rejected}
  }
}

export async function sendOriginals(platform: Platform, target: string, batch: Batch) {
  return transfers.track(() => deliverBatch(platform, target, batch))
}

async function deliverBatch(platform: Platform, target: string, batch: Batch) {
  const outcome = { accepted: 0, rejected: batch.rejected, unknown: 0 }
  for (const file of batch.files) {
    let receipt: FileReceipt = 'unknown'
    try {
      receipt = platform.sendOriginal ? await platform.sendOriginal(target, file) : 'rejected'
    } catch { /* A dropped response must never cause an automatic replay. */ }
    if (receipt === 'accepted') outcome.accepted++
    else if (receipt === 'rejected') outcome.rejected++
    else outcome.unknown++
  }
  counters.filesAccepted += outcome.accepted
  counters.filesRejected += outcome.rejected
  counters.filesUnknown += outcome.unknown
  return outcome
}
