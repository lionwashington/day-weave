import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { recordTurn } from '../src/capture/turn.js'
import { scanTurns } from '../src/capture/turn-plan.js'
import { acknowledgeCaptureSnapshot } from '../src/capture/snapshot.js'
import { pendingDistill, planDistill } from '../src/capture/distill-plan.js'
import { parseFrontmatter } from '../src/knowledge-store/markdown.js'

describe('scoped Workshop turns', () => {
  let root: string, raw: string
  const at = (...parts: string[]) => join(root, ...parts)
  const turn = { mate:'one', source:'codex' as const, session:'shared', turn:'nested', user:'example', assistant:'answer' }
  const set = (capture = '[one, two]') => writeFileSync(at('config/config.yaml'),
    'channels: {capture: ' + capture + '}\nknowledge_base_path: ' + JSON.stringify(at('memory')) +
    '\ndistiller: {runtime: codex, max_turns: 1}\n')
  const files = () => readdirSync(raw).filter(f => f.endsWith('.md'))
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'scoped-kb-'))
    raw = at('memory/raw')
    mkdirSync(at('config')); mkdirSync(at('state'))
    for (const [key,value] of Object.entries({KA_HOME:root, KA_CONFIG_DIR:at('config'), KA_CONFIG:at('config/config.yaml'),
      KA_STATE_DIR:at('state'), KA_DISTILL_RUNTIME:'codex'})) vi.stubEnv(key,value)
    set()
  })
  afterEach(() => { vi.unstubAllEnvs(); rmSync(root,{recursive:true,force:true}) })

  it('fails closed for missing, malformed or revoked consent and pause markers', async () => {
    for (const value of ['[]','one','[one, 42]','[one, "../bad"]']) {
      set(value)
      expect(await recordTurn(turn)).toBe('excluded')
    }
    set()
    for (const marker of ['state/paused','config/kb-disabled']) {
      writeFileSync(at(marker),'')
      expect(await recordTurn(turn)).toBe('excluded')
      expect(() => scanTurns(at('plan'))).toThrow()
      rmSync(at(marker))
    }
    expect(existsSync(raw)).toBe(false)
    await recordTurn(turn)
    set('[two]')
    expect(scanTurns(at('plan')).selected).toBe(0)
    expect(files()).toHaveLength(1)
    set()
    expect(scanTurns().pending).toBe(1)
  })

  it('deduplicates observers, separates runtimes, mates and sessions and bounds the plan', async () => {
    expect(await recordTurn({...turn,assistant:''})).toBe('incomplete')
    const results = await Promise.all([recordTurn(turn), recordTurn({...turn, assistant:'richer text'})])
    expect(results.sort()).toEqual(['duplicate','saved'])
    for (const update of [{session:'next'},{mate:'two'},{source:'antigravity' as const}])
      await recordTurn({...turn,...update})
    expect(scanTurns(at('plan'))).toMatchObject({ pending:4, selected:1, deferred:3 })
    expect(files()).toHaveLength(4)
    expect(statSync(join(raw,files()[0])).mode & 0o777).toBe(0o600)
    expect(planDistill(raw,'shared',100,at('legacy')).count).toBe(0)
  })

  it('audits a stale capture, acknowledges a fixed prefix, and keeps the extension pending', async () => {
    const hook = { start:0,end:20,bytes:20,timestamp:'2001-01-01T00:00:00.000Z',body:'## User\n\nexample\n\n## Assistant\n\nanswer' }
    await recordTurn({...turn, hook})
    const r = scanTurns(at('plan'))
    expect(r.warnings).toEqual(['one:stale','two:unseen'])
    await recordTurn({...turn, hook:{...hook,end:40,body:hook.body+'\n\n## Assistant\n\nnext'}})
    expect(acknowledgeCaptureSnapshot(at('plan/0.json'),['example']).complete).toBe(false)
    expect(pendingDistill(at('plan/plan.json')).complete).toBe(true)
    expect(scanTurns(at('next')).pending).toBe(1)
    expect(JSON.parse(readFileSync(at('next/0.json'),'utf8')).processedPrefix).toBe(2)
    expect(acknowledgeCaptureSnapshot(at('next/0.json'),['example']).complete).toBe(true)
    expect(scanTurns().pending).toBe(0)
    expect(parseFrontmatter(readFileSync(join(raw,files()[0]),'utf8')).data.distilled).toBe(true)
  })

  it('rejects unsafe raw roots and damaged turns without publishing a plan', async () => {
    mkdirSync(at('memory'))
    symlinkSync(at('state'),raw)
    await expect(recordTurn(turn)).rejects.toThrow('unsafe')
    rmSync(raw)
    await recordTurn(turn)
    writeFileSync(join(raw,files()[0]),'corrupted')
    expect(() => scanTurns(at('plan'))).toThrow('invalid turn')
    expect(existsSync(at('plan/plan.json'))).toBe(false)
  })
})
