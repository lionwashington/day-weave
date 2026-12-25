import { Command, InvalidArgumentError, Option } from 'commander'

const invalid = (): never => { throw new InvalidArgumentError('invalid value') }
export function program(managed: boolean) {
  const root = new Command('ka').description('Day Weave · Knowledge Assistant CLI')
    .exitOverride().helpCommand(false).showSuggestionAfterError(false)
    // Commander diagnostics can contain private command text. Only render
    // names from the command tree on errors, never untrusted argv.
    .configureOutput({ writeErr: () => {} })
    .configureHelp({ helpWidth: 96 })
    .addHelpText('after', '\nUse ka help <group> [verb] or append --help. Examples:\n' +
      '  ka workshop attach\n  ka workshop spawn-mates NAME DIR\n  ka services doctor\n' +
      '  ka channel status --json\n  ka kb status\n' +
      'KA_HOME selects the installation. OPS_CONFIG overrides workshop.yaml. NO_COLOR disables color.')
  workshop(root.command('workshop'))
  services(root.command('services'))
  const auth = root.command('auth').description('Local Channel and KB authentication; not provider credentials')
  auth.command('doctor').description('Read-only check of data boundaries, permissions, installed readers and credential health')
    .option('--path <directory>', 'Also inspect an external private data or backup directory')
  auth.command('status').description('Inspect local credentials without showing their values (not a live service check)')
  for (const [verb, description] of [
    ['enable', 'Enroll an existing or fresh installation in private socket mode'],
    ['rotate', 'Replace the local key atomically; new requests use it immediately'],
    ['recover', 'Replace a missing or damaged key in an enrolled installation'],
  ]) {
    const cmd = auth.command(verb).description('Preview: ' + description)
      .option('--execute', 'Apply the change; default is read-only')
    if (verb !== 'rotate') cmd.option('--drained', 'Confirm all old services, panes and jobs are stopped')
  }
  root.command('config').description('Private configuration upgrades')
    .command('migrate').description('Preview KB consolidation, old Channel list retirement and removal of memory.frozen_snapshot')
    .option('--readers-reloaded', 'Attest that all runners, hooks and long-lived readers use the new policy')
    .option('--execute', 'Apply after draining; check requires_host in the preview')
    .addHelpText('after', 'Review fields and removed before applying. Other memory keys and existing logs are preserved.\n' +
      'On managed hosts, only private cleanup with no service impact can run without host authorization.\n' +
      'Assign every prompt a mate, including disabled jobs. Migration never changes recipients.')
  channel(root.command('channel'))
  kb(root.command('kb'))
  cron(root.command('cron'), managed)
  root.command('status').description('Read-only readiness summary. Exit 0 healthy, 1 degraded, 2 session down or invalid configuration.')
  root.command('doctor').description('Read-only consistency checks and recovery hints. Exit 0 OK, 1 issues, 2 invalid arguments or Channel configuration.')
    .addHelpText('after', 'Guarded installs: compare installed source, local main and live remote main. A pending push is expected before production acceptance.')
  return root
}

export function pathOf(command: Command): string[] {
  return command.parent ? [...pathOf(command.parent), command.name()] : []
}

// Resolve help against the real hierarchy, before required arguments, config
// checks or actions. A help request must never become an option value.
export function select(root: Command, args: string[]) {
  const tokens = [...args]
  let current = root
  let help = !args.length || args.includes('-h') || args.includes('--help')
  while (tokens.length) {
    const word = tokens[0]
    if (word === 'help' || word === '-h' || word === '--help') {
      tokens.shift()
      help = true
      continue
    }
    const child = current.commands.find(c => c.name() === word || c.aliases().includes(word))
    if (!child) break
    current = child
    tokens.shift()
  }
  if (!help && current.parent === root) {
    const fallback = current.name() === 'workshop' ? 'start' : 'status'
    if ((current.name() === 'workshop' && (!tokens.length || tokens[0].startsWith('-'))) ||
        (['services', 'channel'].includes(current.name()) && !tokens.length)) {
      current = current.commands.find(c => c.name() === fallback)!
    }
    if (['cron', 'kb', 'config', 'auth'].includes(current.name()) && !tokens.length) help = true
  }
  // distill is both a leaf (options only) and the parent of status.
  if (tokens.length && current.commands.length &&
      (current.name() !== 'distill' || !tokens[0].startsWith('-'))) {
    invalid()
  }
  return { current, help, tokens }
}

export function parseLeaf(cmd: Command, tokens: string[]) {
  if (tokens.includes('--')) invalid()
  for (const opt of cmd.options) {
    if (opt.long === '--env') continue
    let seen = false
    cmd.on('option:' + opt.name(), () => {
      if (seen) invalid()
      seen = true
    })
  }
  // select() resolved the full command path. Do not let a misplaced child
  // after flags silently turn a status query into its parent's write action.
  cmd.hook('preSubcommand', invalid).action(() => {}).parse(tokens, { from: 'user' })
  const opts = cmd.opts()
  if (cmd.parent?.name() === 'cron' && ['add', 'update'].includes(cmd.name())) {
    if (opts.mate !== undefined && (!/^[a-z0-9_-]{1,64}$/.test(opts.mate) ||
      (opts.kind !== undefined && opts.kind !== 'inject-prompt'))) invalid()
    if (cmd.name() === 'add' && (opts.kind === 'inject-prompt') !== (opts.mate !== undefined)) invalid()
  }
  if (cmd.name() === 'distill' && opts.sessionId && !opts.jsonl) invalid()
  if (opts.recover && process.env.DRY_RUN === '1') invalid()
  if (['upgrade','codex-upgrade'].includes(cmd.name()) && ((opts.recover && !opts.execute) ||
    (opts.execute && process.env.DRY_RUN === '1'))) invalid()
  const operands = cmd.processedArgs.flat().filter(s => s !== undefined).map(value)
  if (cmd.name() === 'benchmark' && !operands.length && !process.env.KA_KB_EVAL_FIXTURE) invalid()
  if (cmd.name() === 'start' && operands.length && (opts.all || opts.only)) invalid()
  if (pathOf(cmd)[0] === 'services' && opts.execute && tokens.at(-1) !== '--execute') invalid()
  return { path: pathOf(cmd), opts, operands }
}
const value = (s: string) => s && !s.startsWith('-') ? s : invalid()
const once = (s: string, previous?: unknown) => previous === undefined ? value(s) : invalid()
const positive = (s: string) => /^[1-9]\d*$/.test(s) ? s : invalid()
const dry = (c: Command) => c.option('--dry-run', 'Show the plan without executing')
const layout = (c: Command) => dry(c)
  .addOption(new Option('--pane', 'Split panes (default)').conflicts('window'))
  .option('--window', 'One window per mate')
  .option('--skip-daemon', 'Skip the Channel availability warning')
const recover = (c: Command, help = 'Reconcile an interrupted transaction') => dry(c)
  .addOption(new Option('--recover', help).conflicts('dryRun'))

function workshop(c: Command) {
  c.description('Manage mates; bare workshop starts defaults. Connect with ka workshop attach.')
  c.command('attach').description('Join the configured tmux session. Detach with Ctrl-b d.')
  layout(c.command('start [mate]').description('Start one declared mate or the default set'))
    .option('--all', 'Include optional mates')
    .addOption(new Option('--only <names>', 'Comma-separated selection').conflicts('all')
      .argParser((s, old) => /^[\w][\w-]*(,[\w][\w-]*)*$/.test(s) ? once(s, old) : invalid()))
  dry(c.command('stop [mate]').description('Stop one mate or the session. Managed stops pause recovery.'))
    .addOption(new Option('--skip-daemon').hideHelp())
  layout(c.command('restart [mate]').description('Restart one mate or the WHOLE session. Drain first.'))
    .addHelpText('after', 'Run as the installation owner. Omit the mate only to stop all and start defaults.\nA restart is not a new-session request. An empty Codex thread may get a new ID.')
  layout(c.command('spawn-mates <mate> [workdir]').description('Register with a directory, or start by name'))
  dry(c.command('remove-mate <mate>').alias('remove').description('Stop and unregister; retain workdir'))
    .option('-y, --yes', 'Skip confirmation')
  c.command('startup-plan').description('Print the default selection as JSON (read-only)')
  c.command('restore-defaults').description('Restore missing defaults serially, respecting pauses')
  c.command('check-defaults').description('Verify default bindings and readiness (read-only)')
  const filter = () => new Option('--runtime <name>', 'Limit to one runtime').choices(['codex','antigravity'])
  const upgrade = (cmd: Command) => recover(cmd,
    'With --execute, manually recover only the interrupted mate; never run the installer').addOption(
    new Option('--execute', 'Upgrade idle mates serially. After a transient Channel verification failure, the next matching run only rechecks that mate once').conflicts('dryRun'))
  c.command('update-check').description('Cache stable runtime versions without installing or restarting').addOption(filter())
  upgrade(c.command('upgrade').description('Preview runtime updates; --execute rolls opted-in idle mates serially')).addOption(filter())
  c.command('codex-check').description('Shortcut for update-check --runtime codex')
  upgrade(c.command('codex-upgrade').description('Shortcut for upgrade --runtime codex'))
  c.command('runtime-status <mate>').description('Inspect the active runtime and its session')
  recover(c.command('new-session <mate>').description('Rotate the Codex thread for this mate'))
  recover(c.command('switch-runtime <mate>').description('Keep workdir and separate native sessions')
    .argument('<runtime>', 'codex or antigravity', s => ['codex', 'antigravity'].includes(s) ? s : invalid()))
    .option('--model <id>', 'Target runtime model', once)
  c.command('peek <mate>').argument('[lines]', 'Positive line count', positive)
    .description('Read private pane text (60 lines by default)')
  c.command('poke <mate> <keys...>').description('Send recovery keystrokes to a pane')
  c.command('status').description('Alias for ka status')
}

function services(c: Command) {
  c.description('Native systemd or system LaunchDaemon jobs. Bare services checks status.')
  const roles = 'Use installed keys from status: channel, workshop, kb, serve, mount, probe, recover or job.NAME.'
  c.addHelpText('after', '\n' + roles)
  c.command('plan').description('Preview definitions and changes as JSON')
  c.command('export <directory>').description('Write definitions to a new directory, no activation')
  c.command('render <directory>').description('Legacy v1 only: render definitions')
  const agent = c.command('agent').description('Optional, administrator-enrolled local service agent (v2)')
  agent.command('export <directory> <roles> [operator-uid]')
    .description('Export channel, kb, channel,kb or all (systemd/launchd catalog + releases) for host review. No installation.')
  agent.command('status <role> [instance]').description('Check pinned service and PID; optional delegated instance')
  for (const verb of ['start','stop','restart','reset-failed']) {
    agent.command(verb + ' <role> [instance]').description('Preview scoped ' + verb + ' of one enrolled service' + (verb === 'reset-failed' ? ' (systemd only)' : ''))
      .option('--execute', 'Append last to execute via the host agent')
      .addHelpText('after', '\n' + roles + ' Use timer.job.NAME for scheduling and job.NAME for an invocation. On launchd pause only when idle; load the schedule before starting an invocation.')
  }
  agent.command('upgrade <role> [instance]').description('Build from clean local main, install and health-check channel or kb, with rollback (all grant)')
    .option('--when-idle', 'Own Channel only: defer until idle')
    .option('--execute', 'Append last to deploy; preview never builds or switches')
  agent.command('rollback <role> [instance]').description('Restore the last verified channel or kb release (all grant)')
    .option('--when-idle', 'Own Channel only: defer until idle')
    .option('--execute', 'Append last to activate the retained generation')
  agent.command('apply <role>').description('Preview one verified code-only release (own installation)')
    .option('--when-idle', 'Channel only: wait outside the invoking turn for at most ten minutes')
    .option('--execute', 'Append last to activate, verify and roll back a failed release')
  for (const verb of ['install', 'apply', 'uninstall']) {
    c.command(verb).description('Preview ' + verb + ' of managed service definitions')
      .option('--execute', verb === 'apply' ? 'Append last; only actual service changes require host authorization'
        : 'Append last to perform this change with host authorization')
  }
  c.command('status [role]').description('Check readiness; scheduled does not mean executed')
    .addHelpText('after', roles)
  c.command('doctor [role]').description('Check readiness, unit integrity and global drift')
    .addHelpText('after', roles)
  for (const verb of ['start', 'stop', 'restart']) {
    c.command(verb + ' [role]').description('Immediate ' + verb + '; ALL jobs if role omitted. Drain first.')
      .option('--execute', 'Append last for host administrator operation; NOT a preview switch')
      .addHelpText('after', roles)
  }
}

function lifecycle(c: Command) {
  for (const verb of ['start', 'stop', 'restart']) {
    c.command(verb).description('Immediate ' + verb + '; delegates to the manager when enabled')
      .addHelpText('after', 'Drain before stopping or restarting. Check readiness afterwards.')
  }
}

function channel(c: Command) {
  c.description('Configured Telegram, Lark or WhatsApp daemon; bare channel checks status')
    .addHelpText('after', 'In chat: to main selects a mate without a model turn; to main: hello selects and sends.\nIn WhatsApp self-chat, plain notes and files then go to that mate, even after restart.')
  lifecycle(c)
  c.command('status').description('Check inbound, attachments and mates; show Lark polls and bot receipts or WhatsApp mode and connection')
    .option('--json', 'Print raw status JSON on stdout; keep private')
    .addHelpText('after', 'A selection alone is not a model dispatch. For self-chat compare accepted, dispatches and replies.')
  c.command('config').description('Open config and secrets in the local editor')
  c.command('login').description('Pair WhatsApp via QR in a private host terminal as the installation owner (Baileys; Channel stopped)')
    .addHelpText('after', 'Dedicated: distinct service_number and owner_number. Self-chat: self_chat: true and owner_number only.\nKeep numbers in secrets.yaml; never pass them on the command line. Pairing does not start Channel.')
  c.command('hook-report').description('Summarize reply-safety activity')
    .addOption(new Option('--hours <hours>', 'Lookback, default 24').conflicts('since')
      .argParser((s, old) => Number.isFinite(Number(s)) && Number(s) > 0 ? once(s, old) : invalid()))
    .option('--since <time>', 'Local YYYY-MM-DD HH:MM', once)
    .option('--log <path>', 'Private hook log', once)
}

function cron(c: Command, managed: boolean) {
  c.description(managed ? 'Managed business jobs. Edits preview first; run is immediate.'
    : 'Standalone schedules. Changes are immediate unless explicitly previewed.')
  const edit = (verb: string, description: string) => {
    const cmd = c.command(verb).description(description)
    if (managed) cmd.option('--execute', 'Apply after preview; requires_host indicates whether host authorization is needed')
    return cmd
  }
  c.command('list').description('List jobs, prompt recipients and latest results')
  c.command(managed ? 'status [name]' : 'status').description('Check registration and last scheduled results')
  c.command('run <name>').description('Run immediately, not a preview')
  edit('enable <name>', 'Enable a job')
  edit('disable <name>', 'Disable a job without removing it')
  const remove = edit('remove <name>', 'Remove a job, keeping its history by default')
  const add = edit('add', 'Add an enabled shell job unless specified otherwise')
    .requiredOption('--name <name>', 'Unique job name', once)
    .option('--disabled', 'Create disabled')
    .option('--env <key=value>', 'Repeatable, never pass secrets', (s: string, a: string[] = []) => {
      if (!/^[A-Za-z_]\w*=/.test(s)) invalid()
      return [...a, s]
    })
  for (const cmd of managed ? [add, edit('update <name>', 'Change supplied fields only')] : [add]) {
    cmd.addOption(new Option('--schedule <schedule>', 'Interval, daily time or cron').argParser(once).makeOptionMandatory(cmd === add))
      .addOption(new Option('--command <text>', 'Job command or prompt').argParser(once).makeOptionMandatory(cmd === add))
      .addOption(new Option('--kind <kind>', 'Job type').choices(['shell', 'ka-cli', 'inject-prompt']))
      .option('--mate <name>', 'One registered Workshop name; required for new inject-prompt jobs only', once)
      .option('--description <text>', 'Job description', once)
  }
  if (managed) {
    c.command('report').description('Current morning-brief checks: latest due results, freshness and unresolved issues')
      .option('--json', 'Include sanitized per-check status and local timestamps')
    c.command('history <name>').description('Manual and scheduled results without job output')
      .option('--limit <count>', '1..100, default 10', s => Number(positive(s)) <= 100 ? s : invalid())
  } else {
    add.addOption(new Option('--enabled', 'Create enabled').conflicts('disabled'))
    remove.option('--purge-logs', 'Also delete job logs')
    dry(c.command('install').description('Sync the catalog to this host'))
      .option('--only <name>', 'Sync one job', once)
    c.command('uninstall').description('Remove scheduled units, not the catalog')
    c.command('import').description('Migrate legacy jobs')
  }
}

function kb(c: Command) {
  c.description('Optional KB; FTS5 by default, embedding opt-in. Disabled is not down.')
  lifecycle(c)
  c.command('status').description('Check retrieval readiness or show disabled profile')
  c.command('capture').description('Inspect turn capture from kb.capture.mates independently of retrieval')
    .command('status').description('Capture freshness, acknowledged/total turns, pending work and warnings')
    .option('--json', 'Emit counts and timestamps only, never turn text')
  c.command('reindex').description('Refresh the selected index')
    .option('--full', 'Full refresh')
    .addOption(new Option('--mode <mode>', 'Index selection').choices(['embedding', 'fts5', 'all']))
  c.command('benchmark [fixture]').description('Compare retrieval on a private fixture (default KA_KB_EVAL_FIXTURE)')
    .argument('[mode]', 'embedding, fts5 or both', s => ['embedding', 'fts5', 'both'].includes(s) ? s : invalid())
  c.command('lint').description('Check KB structure; read-only unless --fix')
    .option('--kb <path>', 'KB root', once).option('--config <path>', 'Config file', once)
    .option('--json', 'Machine-readable report').option('--fix', 'Regenerate the catalog INDEX only')
  const distill = dry(c.command('distill').description('Distill pending mate turns or the configured legacy source'))
    .option('--jsonl <path>', 'Explicit native transcript for legacy recovery only', once)
    .option('--session-id <id>', 'Override the derived session ID', once)
    .option('--background', 'Compatibility flag; background is already the default')
  distill.command('status').description('Inspect the background run and verified batch progress')
    .option('--json', 'Emit JSON')
}
