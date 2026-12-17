import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routes, kbService, hasRetiredSnapshot } from '../shared/cli/dist/routing.mjs'

test('retire only the old boolean, including inline maps and comments', () => {
  const prefix = 'kb: {path: /tmp/demo}\nchannels: {lark: {port: 1234}}\n'
  for (const [section, kept] of [
    ['memory:\n  frozen_snapshot: true\n', ''],
    ['memory: {frozen_snapshot: false}\n', ''],
    ['memory:\n  frozen_snapshot: true # obsolete\n  other: "yes"\n', 'memory:\n  other: "yes"\n'],
    ['memory: {other: 2, frozen_snapshot: false}\n', 'memory: {other: 2}\n'],
    ['memory: {frozen_snapshot: true, other: 2}\n', 'memory: {other: 2}\n'],
    ['memory: {a: 1, frozen_snapshot: true, b: 2}\n', 'memory: {a: 1, b: 2}\n'],
  ]) {
    const before = prefix + section + 'unrelated: true\n'
    assert.equal(hasRetiredSnapshot(before), true)
    const r = routes(before)
    assert.deepEqual(r.removed, ['memory.frozen_snapshot'])
    assert.deepEqual(r.fields, [])
    assert.equal(r.candidate, prefix + kept + 'unrelated: true\n')
    assert.equal(kbService(before).stamp, kbService(r.candidate).stamp)
    assert.deepEqual(routes(r.candidate).removed, [])
    assert.equal(routes(r.candidate).candidate, r.candidate)
  }
  assert.equal(routes('# kept\r\nmemory:\r\n  frozen_snapshot: false\r\n').candidate, '# kept\r\n{}\r\n')
  const other = '# memory: {frozen_snapshot: true}\nother: {frozen_snapshot: true}\nmemory: {}\n'
  assert.equal(hasRetiredSnapshot(other), false)
  assert.equal(routes(other).candidate, other)
  assert.throws(() => routes('memory: {frozen_snapshot: {unknown: 1}}'))
})

test('normalize partial upgrades, nested custom ports, and stop on any conflicting key', () => {
  const text = 'channel_kind: telegram\nknowledge_base_path: "/tmp/not a live kb"\n' +
    'kb: {capture: {mates: [first]}}\ndistiller: {runtime: codex}\nretrieval: {daemon: {port: 18001}}\n'
  const {candidate,fields} = routes(text)
  assert.deepEqual(fields, ['kb.path','kb.distill','kb.retrieval'])
  assert.equal(routes(candidate).candidate, candidate)
  assert.equal(kbService(text).port, 18001)
  assert.equal(kbService(candidate).port, 18001)
  assert.equal(kbService(candidate).stamp, kbService(candidate.replace('codex','cc')).stamp)
  assert.notEqual(kbService(candidate).stamp, kbService(candidate.replace('live','other')).stamp)
  assert.equal(routes(candidate + 'retrieval: {daemon: {port: 1234}}\n').conflict, true)
  assert.doesNotMatch(routes(candidate + 'distiller: {runtime: codex}\n').candidate, /^distiller:/m)
  const upgraded = routes('distiller: {interval: 20m, runtime: codex}\n').candidate
  assert.match(upgraded, /runtime: codex/)
  assert.doesNotMatch(upgraded, /interval/)
})

test('relocating KB keys on both sides of channels preserves its service fingerprint', () => {
  const channel = 'channels:\n  telegram:\n    port: 10001\n\n'
  const old = 'knowledge_base_path: /tmp/demo\nkb: {capture: {mates: []}}\n\n' +
    channel + 'distiller: {runtime: cc}\n\n# retrieval settings\nretrieval: {mode: fts5}\n\nmemory: {}\n'
  const {candidate} = routes(old)
  assert.ok(candidate.includes(channel + 'kb:\n'))
  assert.equal(routes(candidate).candidate, candidate)
})

test('legacy flow map keeps scalar types, transport fields and following comments', () => {
  const before = 'channels: {capture: ["00", "true", "00"], telegram: {port: 1234}, inject: []} # retained\n'
  const result = routes(before)
  assert.equal(result.candidate, 'kb:\n  capture:\n    mates: ["00","true"]\nchannels: {telegram: {port: 1234}} # retained\n')
  assert.equal(routes(result.candidate).candidate, result.candidate)
  assert.equal(routes('channels: {inject: []}').candidate, 'channels: {}')
})

test('empty consent stays empty; ignore order, not case; do not reformat unrelated YAML', () => {
  const old = 'channels:\n  capture: []\n'
  assert.match(routes(old).candidate, /mates: \[\]/)
  const canonical = 'kb: {capture: {mates: [a, b]}}\n'
  assert.equal(routes(canonical + old).conflict, true)
  assert.equal(routes(canonical + 'channels: {capture: [a, B]}').conflict, true)
  const duplicate = routes(canonical + 'channels:\n  capture: [b, a, a]\n')
  assert.equal(duplicate.capture, 'duplicate')
  assert.ok(duplicate.candidate.startsWith(canonical))
  const unrelated = '# comment\nchannels:\n  lark: {port: 1111}\nprivate: |\n  channels:\n    capture: [a]\n'
  assert.equal(routes(unrelated).candidate, unrelated)
})

test('reject ambiguous representations and unsupported references', () => {
  for (const body of ['channels: {capture: null}', 'channels: {inject: "x"}',
    'channels:\n  capture: [a]\n  capture: [b]', 'names: &list [a]\nchannels: {capture: *list}',
    'channels: {capture: [a]}\n---\nkb: {}', 'channels: {capture: ["a/b"]}']) {
    assert.throws(() => routes(body))
  }
})
