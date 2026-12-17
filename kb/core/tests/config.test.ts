import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { loadConfig, isCaptureChannelAllowed, injectChannels, type KaConfig } from '../src/config.js'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

describe('loadConfig', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'ka-test-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true })
  })

  it('normalizes old, new and identical mixed KB settings without changing targets', () => {
    const file = join(tempDir, 'config.yaml')
    const legacy = 'knowledge_base_path: /tmp/fixture/kb\ndistiller: {runtime: codex, parallelism: 3}\nretrieval: {daemon: {port: 17234}}\n'
    const nested = 'kb:\n  path: /tmp/fixture/kb\n  distill: {runtime: codex, parallelism: 3}\n  retrieval: {daemon: {port: 17234}}\n'
    for (const data of [legacy, nested, legacy + nested]) {
      writeFileSync(file, data)
      const c = loadConfig(file)
      expect(c.kb).toEqual({path:'/tmp/fixture/kb', capture:{mates:[]},
        distill:{runtime:'codex',parallelism:3},
        retrieval:{mode:'fts5',max_results:5,daemon:{host:'127.0.0.1',port:17234}}})
      expect(c.workspace_path).toBe('/tmp/fixture')
      expect(c.distiller).toBe(c.kb.distill)
      expect(c.retrieval).toBe(c.kb.retrieval)
    }
    for (const field of ['knowledge_base_path: /tmp/other', 'distiller: {runtime: cc}', 'retrieval: {}']) {
      writeFileSync(file, nested + field)
      expect(() => loadConfig(file)).toThrow(/Conflicting KB settings/)
    }
    writeFileSync(file, 'channels: {capture: [old]}\n' + nested)
    expect(loadConfig(file).kb.capture.mates).toEqual([])
  })

  it('ignores the retired memory switch without changing effective configuration', () => {
    const file = join(tempDir, 'config.yaml')
    writeFileSync(file, 'kb: {capture: {mates: [alpha]}}\n')
    const clean = loadConfig(file)
    expect(clean).not.toHaveProperty('memory')
    writeFileSync(file, 'kb: {capture: {mates: [alpha]}}\nmemory: {frozen_snapshot: true}\n')
    expect(loadConfig(file)).toEqual(clean)
  })

  it('loads config from YAML and ignores the obsolete distiller interval', () => {
    const configPath = join(tempDir, 'config.yaml')
    writeFileSync(configPath, `
channel_kind: lark
knowledge_base_path: /tmp/my-kb
distiller:
  interval: "1h"
  runtime: codex
retrieval:
  mode: fts5
  max_results: 10
`)

    const config = loadConfig(configPath)

    expect(config.knowledge_base_path).toBe('/tmp/my-kb')
    expect(config.channel_kind).toBe('lark')
    expect(config.distiller).not.toHaveProperty('interval')
    expect(config.distiller.runtime).toBe('codex')
    expect(config.state_dir).toBeDefined()
    expect(config.retrieval.max_results).toBe(10)
    expect(config.retrieval.mode).toBe('fts5')
  })

  it('returns defaults when the explicit config file is missing', () => {
    const config = loadConfig(join(tempDir, 'missing.yaml'))

    expect(config.knowledge_base_path).toBeDefined()
    expect(config.workspace_path).toBeDefined()
    expect(config.distiller).not.toHaveProperty('interval')
    expect(config.distiller.runtime).toBe('cc')
    expect(config.channel_kind).toBe('telegram')
    expect(config.retrieval.mode).toBe('fts5')
  })

  it('rejects an unknown distill runtime', () => {
    const configPath = join(tempDir, 'config.yaml')
    writeFileSync(configPath, `distiller:\n  runtime: unknown\n`)
    expect(() => loadConfig(configPath)).toThrow()
  })

  it('expands ~ in knowledge_base_path', () => {
    const configPath = join(tempDir, 'config.yaml')
    writeFileSync(configPath, `knowledge_base_path: ~/my-kb`)

    const config = loadConfig(configPath)

    expect(config.knowledge_base_path).not.toContain('~')
    expect(config.knowledge_base_path).toContain('my-kb')
  })

  it('fail-closed: channels default to empty (do nothing) when not configured', () => {
    // Use an isolated config WITHOUT a channels key — must not read the real
    // ~/.knowledge-assistant/config.yaml (which does configure channels).
    const configPath = join(tempDir, 'config.yaml')
    writeFileSync(configPath, `knowledge_base_path: /tmp/kb\n`)
    const c = loadConfig(configPath)
    expect(c.channels.capture).toEqual([])
    expect(c.channels.inject).toEqual([])
  })

  it('reads explicit channels.capture / channels.inject lists', () => {
    const configPath = join(tempDir, 'config.yaml')
    writeFileSync(configPath, `channels:\n  capture:\n    - main\n    - beta\n  inject:\n    - main\n`)
    const c = loadConfig(configPath)
    expect(c.channels.capture).toEqual(['main', 'beta'])
    expect(c.kb.capture.mates).toEqual(['main', 'beta'])
    expect(c.capture_key).toBe('channels.capture')
    expect(c.channels.inject).toEqual(['main'])
  })

  it('scopes consent to kb.capture.mates, never merging old names or cron destinations', () => {
    const path = join(tempDir, 'config.yaml')
    writeFileSync(path, 'kb: {capture: {mates: [alpha, alpha, beta]}}\nchannels: {capture: [old], inject: [other]}\n')
    const c = loadConfig(path)
    expect(c.kb.capture.mates).toEqual(['alpha', 'beta'])
    expect(c.channels.capture).toEqual(c.kb.capture.mates)
    expect(c.capture_compat).toBe('conflict')
    expect(isCaptureChannelAllowed('alpha', c)).toBe(true)
    for (const name of ['old', 'other']) expect(isCaptureChannelAllowed(name, c)).toBe(false)
  })

  it.each(['null', '{}', '{capture: []}', '{capture: {}}', '{capture: {mates: []}}',
    '{capture: {mates: alpha}}', '{capture: {mates: [alpha, 3]}}', '{capture: {mates: [alpha, bad/path]}}'])
    ('never revives old consent for empty or invalid kb: %s', kb => {
      const path = join(tempDir, 'config.yaml')
      writeFileSync(path, 'channels: {capture: [alpha]}\nkb: ' + kb + '\n')
      const c = loadConfig(path)
      expect(c.kb.capture.mates).toEqual([])
      expect(isCaptureChannelAllowed('alpha', c)).toBe(false)
    })

  it('reports policy provenance without relying on the order of duplicate lists', () => {
    const path = join(tempDir, 'config.yaml')
    const policy = 'kb: {capture: {mates: [alpha, beta]}}\n'
    writeFileSync(path, policy + 'channels: {capture: [beta, alpha, beta]}\n')
    expect(loadConfig(path).capture_compat).toBe('duplicate')
    writeFileSync(path, policy)
    expect(loadConfig(path)).toMatchObject({ capture_key: 'kb.capture.mates', capture_compat: 'none' })
  })

  it('fail-closed: a wrong-typed channels list falls back to [] and never throws', () => {
    const configPath = join(tempDir, 'config.yaml')
    writeFileSync(configPath, `channels:\n  capture: not-a-list\n  inject: 123\n`)
    expect(() => loadConfig(configPath)).not.toThrow()
    const c = loadConfig(configPath)
    expect(c.channels.capture).toEqual([])
    expect(c.channels.inject).toEqual([])
  })
})

describe('isCaptureChannelAllowed (fail-closed)', () => {
  const cfg = (capture: unknown): any => ({ channels: { capture } })

  it('captures a channel on the whitelist', () => {
    expect(isCaptureChannelAllowed('main', cfg(['main']))).toBe(true)
  })

  it('skips a channel not on the whitelist', () => {
    expect(isCaptureChannelAllowed('beta', cfg(['main']))).toBe(false)
  })

  it('skips an undefined channel (CC outside the workshop)', () => {
    expect(isCaptureChannelAllowed(undefined, cfg(['main']))).toBe(false)
  })

  it('fail-closed: empty whitelist captures NOTHING', () => {
    expect(isCaptureChannelAllowed('main', cfg([]))).toBe(false)
    expect(isCaptureChannelAllowed(undefined, cfg([]))).toBe(false)
  })

  it('fail-closed: missing/malformed channels captures NOTHING and never throws', () => {
    expect(isCaptureChannelAllowed('main', cfg(undefined))).toBe(false)
    expect(isCaptureChannelAllowed('main', cfg('main' as any))).toBe(false)
    expect(isCaptureChannelAllowed('main', {} as any)).toBe(false)
    expect(() => isCaptureChannelAllowed('x', null as any)).not.toThrow()
  })
})

describe('injectChannels (fail-closed)', () => {
  const cfg = (inject: unknown): any => ({ channels: { inject } })

  it('returns the explicit inject list', () => {
    expect(injectChannels(cfg(['main', 'beta']))).toEqual(['main', 'beta'])
  })

  it('fail-closed: empty/missing/malformed → [] and never throws', () => {
    expect(injectChannels(cfg([]))).toEqual([])
    expect(injectChannels(cfg(undefined))).toEqual([])
    expect(injectChannels(cfg('main' as any))).toEqual([])
    expect(injectChannels({} as any)).toEqual([])
    expect(() => injectChannels(null as any)).not.toThrow()
  })

  it('drops non-string / empty entries', () => {
    expect(injectChannels(cfg(['main', '', 42, null, 'x']))).toEqual(['main', 'x'])
  })
})
