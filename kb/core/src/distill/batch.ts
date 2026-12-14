import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { textHash } from '../capture/atomic-update.js'
import { parseFrontmatter } from '../knowledge-store/markdown.js'
import type { CaptureSnapshot } from '../capture/snapshot.js'

export type Job = { path: string; file: string; key: string; day: string; at: number; text: string; origin: string }
export type Context = { topic: string; excerpt: string }[]

export function prepareJob(path: string, root: string): Job {
  const s: CaptureSnapshot = JSON.parse(readFileSync(path, 'utf8'))
  if (s.schema !== 1 || !['codex','antigravity'].includes(s.source) ||
      realpathSync(join(root,'raw')) !== s.rawDir || basename(s.file) !== s.file ||
      !/^[\p{L}\p{N}_. -]+\.md$/u.test(s.file) || textHash(s.body) !== s.hash)
    throw Error('unsafe snapshot')
  const raw = join(s.rawDir, s.file)
  if (!lstatSync(raw).isFile()) throw Error('unsafe raw')
  const { data, content } = parseFrontmatter(readFileSync(raw, 'utf8'))
  const body = content.trim()
  const parts = s.body.split(/(?=^## (?:User|Assistant)$)/m).filter(x => x.trim())
  const prefix = s.processedPrefix
  if (data.id !== s.id || data.source !== s.source ||
      !(body === s.body || body.startsWith(s.body + '\n\n## ')) ||
      !Number.isInteger(prefix) || prefix < 0 || prefix >= parts.length ||
      Number(data.distilled_message_count ?? 0) !== prefix ||
      (prefix && data.distilled_content_hash !== textHash(parts.slice(0,prefix).join('').trim())))
    throw Error('stale snapshot')
  const at = Date.parse(s.timestamp ?? s.file.match(/^\d{4}-\d\d-\d\d/)?.[0] ?? '')
  if (!Number.isFinite(at)) throw Error('missing capture date')
  const day = s.timestamp ? new Intl.DateTimeFormat('en-CA', {
    year:'numeric', month:'2-digit', day:'2-digit',
  }).format(at) : s.file.slice(0,10)
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw Error('bad capture date')
  const key = textHash(JSON.stringify([s.rawDir, s.source, s.file, s.id, s.hash, prefix]))
  return { path, file:s.file, day, at, key, text:parts.slice(prefix).join(''), origin:s.source }
}

// Bound serialized bytes as well as row count. A long single turn is never truncated.
export function partition(jobs: Job[], count: number, bytes: number): Job[][] {
  const groups: Job[][] = []
  let size = 0
  for (const job of jobs) {
    const n = Buffer.byteLength(JSON.stringify(job.text)) + 120
    if (n > 256 * 1024) throw Error('oversized turn')
    if (!groups.length || groups.at(-1)!.length >= count || size + n > bytes) {
      groups.push([])
      size = 0
    }
    groups.at(-1)!.push(job)
    size += n
  }
  return groups
}

function tokens(text: string) {
  // Include overlapping Han bigrams. Avoid sending topic bodies or the full catalog.
  const words = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []
  const han = [...text.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map(m => m[1])
  return new Set([...words,...han].filter(t => !['the','user','and','assistant','this','that','you','for'].includes(t)))
}

// One index per worker. Refresh only touched revisions, including previous waves.
export class TopicIndex {
  private docs = new Map<string,{ revision:string; keys:Set<string>; lines:{text:string;keys:Set<string>}[] }>()
  constructor(private root: string) {}

  refresh() {
    const dir = join(this.root,'topics')
    if (!existsSync(dir)) { this.docs.clear(); return }
    if (!lstatSync(dir).isDirectory()) throw Error('unsafe topic directory')
    const seen = new Set<string>()
    for (const name of readdirSync(dir).sort()) {
      if (!/^[\p{L}\p{N}][\p{L}\p{N}._ -]*\.md$/u.test(name) || name==='INDEX.md') continue
      const path = join(dir,name), st = lstatSync(path,{bigint:true})
      if (!st.isFile()) continue
      const topic = name.slice(0,-3)
      seen.add(topic)
      const revision = [st.ino, st.size, st.ctimeNs].join(':')
      if (this.docs.get(topic)?.revision===revision) continue
      const lines = readFileSync(path,'utf8').split(/\r?\n/).filter(s=>s.length>=6)
        .map(s=>s.slice(0,480)).map(text=>({text,keys:tokens(text)}))
      this.docs.set(topic,{revision,keys:tokens(topic),lines})
    }
    for (const topic of this.docs.keys()) if (!seen.has(topic)) this.docs.delete(topic)
  }

  relevant(jobs: Job[]): Context {
    const query = tokens(jobs.map(j=>j.text).join('\n'))
    const score = (keys:Set<string>) => {
      let n=0
      for (const k of keys) if (query.has(k)) n++
      return n/Math.sqrt(1+keys.size)
    }
    return [...this.docs].map(([topic,doc])=>{
      const lines = doc.lines.map(({text,keys})=>({text,n:score(keys)}))
        .filter(l=>l.n>0).sort((a,b)=>b.n-a.n).slice(0,3)
      const rank = score(doc.keys)*3 + (lines[0]?.n ?? 0)
      return {topic,rank,excerpt:lines.map(l=>l.text).join('\n').slice(0,1000)}
    }).filter(x=>x.rank>0).sort((a,b)=>b.rank-a.rank).slice(0,12)
      .map(({topic,excerpt})=>({topic,excerpt}))
  }
}
