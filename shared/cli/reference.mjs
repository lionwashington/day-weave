import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { program, pathOf } from './dist/ka.mjs'

const target = new URL('../../docs/CLI_REFERENCE.md', import.meta.url)
const lines = [
  '# ka command reference',
  '',
  'Generated from the Commander tree by `pnpm docs:cli`. Do not edit by hand.',
  'See the [manual](KA_CLI_USAGE.md) for examples, prerequisites and operational safeguards.',
  'Append `--help` to any command, or use `ka help GROUP VERB`. Mandatory options are bold.',
  'Use the Cron section matching the installed host profile.',
]
const code = s => '`' + s.replaceAll('|', '\\|') + '`'
function row(cmd) {
  const args = cmd.registeredArguments.map(arg => {
    const term = arg.name() + (arg.variadic ? '...' : '')
    return arg.required ? '<' + term + '>' : '[' + term + ']'
  })
  const usage = code(['ka', ...pathOf(cmd), ...args].join(' '))
  const options = cmd.options.filter(o => !o.hidden).map(o => {
    const flag = code(o.flags)
    const choices = o.argChoices ? ' (' + o.argChoices.map(code).join(', ') + ')' : ''
    return (o.mandatory ? '**' + flag + '**' : flag) + ' ' + o.description + choices
  })
  for (const arg of cmd.registeredArguments) {
    if (arg.description) options.push(code(arg.name()) + ': ' + arg.description)
  }
  const aliases = cmd.aliases().map(a => ' (alias: ' + code(a) + ')').join('')
  lines.push('| ' + usage + aliases + ' | ' + cmd.description() + ' | ' + (options.join('<br>') || '—') + ' |')
  for (const child of cmd.commands) row(child)
}
function section(title, commands) {
  lines.push('', '## ' + title, '', '| Invocation | Behavior | Parameters |', '|---|---|---|')
  for (const cmd of commands) row(cmd)
}
const tree = program(true)
section('Diagnostics', tree.commands.filter(c => !c.commands.length))
for (const cmd of tree.commands.filter(c => c.commands.length && c.name() !== 'cron')) {
  section(cmd.name(), [cmd])
}
section('Cron — managed v2', tree.commands.filter(c => c.name() === 'cron'))
section('Cron — standalone / legacy', program(false).commands.filter(c => c.name() === 'cron'))
const markdown = lines.join('\n') + '\n'
if (process.argv.includes('--check')) {
  if (!existsSync(target) || readFileSync(target, 'utf8') !== markdown) {
    console.error('CLI reference is stale; run pnpm docs:cli')
    process.exitCode = 1
  }
} else writeFileSync(target, markdown)
