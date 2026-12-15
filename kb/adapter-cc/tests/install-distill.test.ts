import { expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '@ka/core'
import { setupClaudeMd } from '../src/install.js'

it('generates host distill guidance, never a recurring job per Claude session', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-cc-schedule-'))
  try {
    const config = join(dir, 'config.yaml')
    writeFileSync(config, 'distiller:\n  interval: 13m\n')
    setupClaudeMd(loadConfig(config), dir)
    const guide = readFileSync(join(dir, 'CLAUDE.md'), 'utf8')
    expect(guide).toContain('ka cron status kb-distill')
    expect(guide).toContain('/kb distill')
    expect(guide).not.toMatch(/recurring cron job|13m|Auto Distill/)
    expect(guide).toContain('### Daily Brief')
  } finally {
    rmSync(dir, { recursive: true })
  }
})
