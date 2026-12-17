// Compatibility only. Explicit cron jobs never consult global settings or KB.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'

try {
  const dir = process.env.KA_CONFIG_DIR || join(process.env.KA_HOME || join(homedir(), '.knowledge-assistant'), 'config')
  const file = process.env.KA_CONFIG || ['config.yaml', 'config.yml'].map(f => join(dir, f)).find(existsSync)
  const names: unknown = file && parse(readFileSync(file, 'utf8'), { logLevel: 'error' })?.channels?.inject
  if (process.argv[2] === '--present') {
    // Diagnostics must not disclose names from an unused configuration.
    process.exitCode = names === undefined ? 1 : 0
  } else if (!Array.isArray(names) || !names.length ||
      !names.every(n => typeof n === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(n))) {
    process.exitCode = 1
  } else {
    console.log([...new Set(names)].join('\n'))
  }
} catch {
  // Never echo private configuration or parser excerpts.
  process.exitCode = 1
}
