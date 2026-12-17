import { loadConfig, injectChannels } from './config.js'

// KB settings. "inject" is retained only for older callers during upgrades.
//
// Usage:  config-cli.js <capture|capture-policy|inject|distill-runtime>
// Lists print one value per line; scalar settings print one line.
//
// FAIL-CLOSED (better to do nothing than the wrong thing): any error, unknown key, or empty/missing
// config yields NO output and exit 0. Callers treat empty output as no consent.
function main(): void {
  const key = process.argv[2]
  let out: string[] = []
  try {
    const config = loadConfig(process.env.KA_CONFIG || undefined)
    if (key === 'capture') out = config.kb.capture.mates
    else if (key === 'capture-policy') out = [config.capture_key + ':' + config.capture_compat]
    else if (key === 'inject') out = injectChannels(config)
    else if (key === 'distill-runtime') {
      process.stdout.write(config.distiller.runtime + '\n')
      return
    }
    // unknown key → out stays []
  } catch {
    out = [] // fail-closed: broken config → emit nothing
  }
  if (Array.isArray(out)) {
    for (const c of out) {
      if (typeof c === 'string' && c.length > 0) process.stdout.write(c + '\n')
    }
  }
}

main()
