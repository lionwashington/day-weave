// Private worker, never a public stdout command. No config values in diagnostics.
import { isDeepStrictEqual } from 'node:util'
import { Document, parseDocument, isMap, isScalar, isAlias, isNode, visit, parse as yaml } from 'yaml'
import { createHash } from 'node:crypto'
import { kbFields, kbLayout } from '../../kb/core/src/kb-layout.js'

// Service settings only. Never feed capture lists or distill tuning into a
// resident daemon fingerprint. Preserve legacy receipts until the keys move.
export function kbService(text: string) {
  const raw = yaml(text, { logLevel: 'error' }) ?? {}
  const kb = kbLayout(raw)
  const port = (kb.retrieval as {daemon?: {port?: number}})?.daemon?.port ?? 7705
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error()
  const stamp = raw.kb?.path !== undefined || raw.kb?.retrieval !== undefined
    ? createHash('sha256').update(JSON.stringify([kb.path, kb.retrieval])).digest('hex') : null
  return { port, stamp }
}

function list(v: unknown): string[] {
  if (!Array.isArray(v) || !v.every(n => typeof n === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(n))) {
    throw Error()
  }
  return [...new Set(v)]
}

function parse(text: string) {
  const doc = parseDocument(text, { logLevel: 'error' })
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) throw Error()
  visit(doc, (_, node) => {
    if (isAlias(node) || (isNode(node) && (node.anchor || node.tag))) throw Error()
  })
  return doc
}

export function hasRetiredSnapshot(text: string) {
  return parse(text).hasIn(['memory', 'frozen_snapshot'])
}

// Called via a private pipe by auth.py. Return only configured locations;
// no config dump, tokens or arbitrary job text in diagnostics.
export function privateRoots(config: string, workshop: string) {
  const raw = parse(config).toJS()
  const kb = kbLayout(raw)
  const paths: Array<[string,string]> = []
  function add(field: string, value: unknown) {
    if (value === undefined) return
    if (typeof value !== 'string' || !value.trim()) throw Error()
    paths.push([field, value])
  }
  add('kb', kb.path)
  add('state', raw.state_dir)
  const mates = workshop ? parse(workshop).toJS().mates : []
  if (!Array.isArray(mates)) throw Error()
  for (const [i, mate] of mates.entries()) {
    if (!mate?.cwd) throw Error()
    add('workspace:' + (i + 1), mate.cwd)
  }
  return paths
}

// Strip only the retired boolean, without serializing unrelated user settings.
function retireSnapshot(text: string) {
  const doc = parse(text)
  const memory = doc.get('memory', true)
  if (!isMap(memory) || !memory.has('frozen_snapshot')) return text
  if (!isMap(doc.contents) || doc.contents.flow) throw Error()
  const expected = doc.toJS()
  if (typeof expected.memory.frozen_snapshot !== 'boolean') throw Error()
  const empty = memory.items.length === 1
  const parent = empty ? doc.contents : memory
  const name = empty ? 'memory' : 'frozen_snapshot'
  const i = parent.items.findIndex(p => isScalar(p.key) && p.key.value === name)
  const {key, value} = parent.items[i]
  if (!isScalar(key) || !key.range || !isNode(value) || !value.range) throw Error()
  let start = key.range[0], end = value.range[2]
  if (parent.flow) {
    const next = parent.items[i + 1]?.key
    const prev = parent.items[i - 1]?.value
    if (isScalar(next) && next.range) end = next.range[0]
    else if (isNode(prev) && prev.range) start = prev.range[1]
    else throw Error()
    if (text.slice(start, end).includes('\n')) throw Error()
  } else {
    const line = text.lastIndexOf('\n', start - 1) + 1
    if (!/^ *$/.test(text.slice(line, start))) throw Error()
    start = line
  }
  if (empty) {
    delete expected.memory
    // Do not add the retired block's trailing blank lines to the preceding
    // Channel section: the native service receipt includes those bytes.
    const previous = parent.items[i - 1]?.key
    if (isScalar(previous) && previous.value === 'channels') {
      end += text.slice(end).match(/^(?:[ \t]*\r?\n)*/)?.[0].length ?? 0
    }
  } else delete expected.memory.frozen_snapshot
  const replacement = Object.keys(expected).length ? '' : (text.includes('\r\n') ? '{}\r\n' : '{}\n')
  const candidate = text.slice(0, start) + replacement + text.slice(end)
  if (!isDeepStrictEqual(parse(candidate).toJS(), expected)) throw Error()
  return candidate
}

function retireChannels(text: string) {
  const doc = parse(text)
  const channels = doc.get('channels', true)
  if (channels !== undefined && !isMap(channels)) throw Error()
  const capture = channels?.has('capture') ?? false
  const inject = channels?.has('inject') ?? false
  if (!capture && !inject) return { capture: 'none', inject, candidate: text }
  if (!channels || !isMap(doc.contents) || doc.contents.flow) throw Error()
  const expected = doc.toJS()
  const move = capture && !doc.has('kb')
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  let insert = ''
  if (capture) {
    const legacy = list(expected.channels.capture)
    if (move) {
      expected.kb = { capture: { mates: legacy } }
      insert = ['kb:', '  capture:', '    mates: ' + JSON.stringify(legacy), ''].join(nl)
    } else {
      const current = list(expected.kb?.capture?.mates)
      if (current.length !== legacy.length || current.some(n => !legacy.includes(n))) {
        return { conflict: true }
      }
    }
    delete expected.channels.capture
  }
  if (inject) {
    list(expected.channels.inject)
    delete expected.channels.inject
  }

  // Reserializing the document would change indentation, scalars and comments
  // used by line-oriented shell readers. Splice only complete legacy entries.
  const line = (at: number) => text.lastIndexOf('\n', at - 1) + 1
  let candidate = text
  let empty = !Object.keys(expected.channels).length
  if (channels.flow) {
    if (!channels.range) throw Error()
    const [start, end] = channels.range
    if (text.slice(start, end).includes('\n')) throw Error()
    const keep = channels.items.flatMap(({key, value}) => {
      if (!isScalar(key) || !key.range || !isNode(value) || !value.range) throw Error()
      return key.value === 'capture' || key.value === 'inject' ? [] :
        [text.slice(key.range[0], value.range[1])]
    })
    candidate = text.slice(0, start) + '{' + keep.join(', ') + '}' + text.slice(end)
  } else for (const { key, value } of [...channels.items].reverse()) {
    if (!isScalar(key) || (key.value !== 'capture' && key.value !== 'inject')) continue
    if (!key.range || !isNode(value) || !value.range) throw Error()
    const start = line(key.range[0])
    const indent = text.slice(start, key.range[0])
    if (!/^ +$/.test(indent)) throw Error()
    const end = value.range[2]
    candidate = candidate.slice(0, start) + (empty ? indent + '{}' + nl : '') + candidate.slice(end)
    empty = false
  }
  if (move) {
    const field = doc.contents.items.find(p => isScalar(p.key) && p.key.value === 'channels')
    if (!isScalar(field?.key) || !field.key.range) throw Error()
    const at = field.key.range[0]
    if (line(at) !== at) throw Error()
    candidate = candidate.slice(0, at) + insert + candidate.slice(at)
  }
  if (!isDeepStrictEqual(parse(candidate).toJS(), expected)) throw Error()
  return { capture: move ? 'move' : capture ? 'duplicate' : 'none', inject, candidate }
}

export function routes(text: string) {
  const cleaned = retireSnapshot(text)
  const result = { ...retireChannels(cleaned), removed: cleaned === text ? [] : ['memory.frozen_snapshot'] }
  if (result.candidate === undefined) return result
  const source = result.candidate
  const doc = parse(source)
  const fields = Object.entries(kbFields).filter(([legacy]) => doc.has(legacy))
  if (!fields.length) return { ...result, fields: [] }
  if (!isMap(doc.contents) || doc.contents.flow) throw Error()
  const expected = doc.toJS()
  let kb
  try { kb = kbLayout(expected) } catch { return { conflict: true } }
  if (!doc.has('kb')) kb.capture = { mates: [] }
  else if (!isMap(doc.get('kb', true))) throw Error()
  if (kb.path !== undefined && (typeof kb.path !== 'string' || !kb.path.trim())) throw Error()
  for (const field of [kb.distill, kb.retrieval]) {
    if (field !== undefined && (!field || typeof field !== 'object' || Array.isArray(field))) throw Error()
  }
  for (const [legacy] of fields) delete expected[legacy]
  expected.kb = kb

  // Re-render only the KB block. Keep Channel settings, shell-readable
  // workspace fields and all other private config bytes untouched.
  const ranges: [number, number][] = []
  const replacement = doc.clone()
  const section = replacement.get('kb', true) ?? replacement.createNode({capture:{mates:[]}})
  if (!isMap(section)) throw Error()
  section.flow = false
  for (const [legacy, key] of fields) {
    if (!section.has(key)) section.set(key, replacement.get(legacy, true))
  }
  // The retired interval has never been a scheduler input. Do not create a
  // misleading kb.distill.interval while moving old executor settings.
  const distill = section.get('distill', true)
  if (doc.has('distiller') && isMap(distill) && distill.has('interval')) {
    distill.delete('interval')
    delete (kb.distill as Record<string, unknown>).interval
  }
  for (const {key, value} of doc.contents.items) {
    if (!isScalar(key) || (key.value !== 'kb' && !Object.hasOwn(kbFields, String(key.value)))) continue
    if (!key.range || !isNode(value) || !value.range) throw Error()
    const at = key.range[0]
    if (at && source[at - 1] !== '\n') throw Error()
    ranges.push([at, value.range[2]])
  }
  if (!ranges.length) throw Error()
  const fresh = new Document({kb: section})
  const block = fresh.toString({lineWidth: 0}).replace(/\n/g, source.includes('\r\n') ? '\r\n' : '\n')
  let candidate = source
  // Native Channel receipts include whitespace and comments up to the next
  // top-level key. If we remove that key, put the KB block in its place so
  // unrelated whitespace further down cannot become part of that receipt.
  const channel = doc.contents.items.findIndex(p => isScalar(p.key) && p.key.value === 'channels')
  const next = channel < 0 ? undefined : doc.contents.items[channel + 1]?.key
  const boundary = isScalar(next) ? next.range?.[0] : undefined
  const anchor = ranges.find(([at]) => at === boundary)?.[0] ?? ranges[0][0]
  for (const [start, end] of ranges.reverse()) {
    candidate = candidate.slice(0, start) + (start === anchor ? block : '') + candidate.slice(end)
  }
  if (!isDeepStrictEqual(parse(candidate).toJS(), expected)) throw Error()
  return { ...result, fields: fields.map(([, key]) => 'kb.' + key), candidate }
}
