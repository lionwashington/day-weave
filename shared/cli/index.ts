import { spawn } from 'node:child_process'
import { realpathSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CommanderError } from 'commander'
import { program, select, parseLeaf, pathOf } from './commands.js'
export { program, pathOf, select, parseLeaf }

// Hand off to fixed executables, never a shell expression. Keep the same PID
// and terminal when possible; support Node 22 releases without execve too.
function execute(file: string, args: string[]) {
  if (process.execve) {
    process.execve(file, [file, ...args], process.env as Record<string, string>)
    return
  }
  const child = spawn(file, args, { stdio: 'inherit' })
  const signals = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const
  for (const sig of signals) process.once(sig, () => child.kill(sig))
  child.on('error', () => {
    console.error('ka: cannot launch backend')
    process.exitCode = 1
  })
  child.on('exit', (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal)
      process.kill(process.pid, signal)
    } else process.exitCode = code ?? 1
  })
}

function run(command: ReturnType<typeof parseLeaf>, flags: string[]) {
  const { path: [group, verb, ...sub], opts, operands } = command
  const root = process.env.KA_HOME!
  const bash = (script: string, ...args: string[]) => execute('/bin/bash', [join(root, script), ...args])
  if (group === 'workshop') {
    // Fixed fields, not another option parser. Keep DRY_RUN for legacy callers.
    return bash('workshop/ops/workshop-actions.sh', verb,
      opts.dryRun || process.env.DRY_RUN === '1' ? '1' : '0',
      opts.all ? '1' : '0', opts.only ?? '', opts.skipDaemon ? '1' : '0',
      opts.yes || opts.execute ? '1' : '0', opts.recover ? '1' : '0', opts.model ?? '',
      opts.window ? 'window' : 'pane', ...(opts.runtime ? [opts.runtime] : []), ...operands)
  }
  if (group === 'status' || group === 'doctor') return bash('shared/ops/' + group + '.sh')
  const args = [verb, ...sub, ...operands, ...flags]
  switch (group) {
    case 'auth':
      return execute('/usr/bin/env', ['python3', '-IB', join(root, 'shared/ops/auth.py'), ...args])
    case 'config':
      return execute('/usr/bin/env', ['python3', '-IB', join(root, 'shared/ops/config_routes.py'), process.execPath, ...flags])
    case 'services':
      return execute('/usr/bin/env', ['python3', '-I', join(root, 'shared/ops/native-services.py'), ...args])
    case 'channel': return bash('channels/ops/daemon.sh', ...args)
    case 'cron': return bash('cron/ops/cron.sh', ...args)
    case 'kb':
      if (existsSync(join(process.env.KA_CONFIG_DIR!, 'kb-disabled')) && verb !== 'stop') {
        if (verb === 'status') console.log('kb: disabled by host profile')
        else {
          console.error('KB disabled by host profile (config/kb-disabled)')
          process.exitCode = 2
        }
        return
      }
      return bash('kb/ops/kb.sh', ...args)
    default: throw new Error('unknown handler')
  }
}

function main(argv: string[]) {
  const root = program(process.env.KA_CLI_MANAGED === '1')
  delete process.env.KA_CLI_MANAGED
  let topic = 'ka'
  try {
    const { current, help, tokens } = select(root, argv)
    topic = ['ka', ...pathOf(current)].join(' ')
    if (help) return current.outputHelp()
    const parsed = parseLeaf(current, tokens)
    const flags: string[] = []
    for (const option of current.options) {
      const v = parsed.opts[option.attributeName()]
      if (v === undefined) continue
      for (const item of Array.isArray(v) ? v : [v]) {
        flags.push(option.long!)
        if (item !== true) flags.push(item)
      }
    }
    run(parsed, flags)
  } catch (error) {
    if (error instanceof CommanderError) {
      // Use only known categories. Commander messages can echo task text.
      const reasons: Record<string, string> = {
        'commander.unknownOption': 'unknown option',
        'commander.missingMandatoryOptionValue': 'missing required option',
        'commander.optionMissingArgument': 'missing option value',
        'commander.missingArgument': 'missing required argument',
        'commander.excessArguments': 'too many arguments',
        'commander.conflictingOption': 'conflicting options',
      }
      console.error(topic + ': ' + (reasons[error.code] ?? 'invalid arguments') + '; see ' + topic + ' --help')
      process.exitCode = 2
    } else {
      console.error(topic + ': command failed; check the CLI installation')
      process.exitCode = 1
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
