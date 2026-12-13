import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseLeaf, program, select } from '../shared/cli/dist/ka.mjs'

// Intentionally a small subset: simple words, quoted arguments and comments.
// Never run a shell, expand variables or invoke the backend.
function validate(line, profile) {
  const args = []
  let rest = line.trim().replace(/^\$\s+/, '')
  while (rest && !rest.startsWith('#')) {
    const word = /^(?:"([^"]*)"|'([^']*)'|([^\s"'\\;|&]+))(?=\s|$)/.exec(rest)
    assert.ok(word, 'Use one simple command per line')
    args.push(word[1] ?? word[2] ?? word[3])
    rest = rest.slice(word[0].length).trimStart()
  }
  assert.equal(args.shift(), 'ka')
  const { current, tokens, help } = select(program(profile === 'managed'), args)
  if (args[0] === 'cron' || (args[0] === 'help' && args[1] === 'cron')) {
    assert.ok(profile, 'Specify the scheduler profile')
  }
  if (help) assert.deepEqual(tokens, [], 'Use a single help topic')
  else parseLeaf(current, tokens)
}

test('handwritten example checks catch profile drift and invalid flags', () => {
  validate('ka cron add --name demo --command "echo # example" --schedule "daily 12:00" # note', 'managed')
  assert.throws(() => validate('ka cron install', 'managed'))
  assert.throws(() => validate('ka cron history demo', 'standalone'))
  assert.throws(() => validate('ka kb lint --unsupported'))
  assert.throws(() => validate('ka services stop --execute channel'))
})

test('README and manual shell examples parse against the shipped CLI', t => {
  const root = new URL('../', import.meta.url)
  const files = readdirSync(new URL('docs/', root), { recursive: true })
    .filter(name => name.endsWith('.md')).map(name => 'docs/' + name)
  const counts = new Map()
  for (const file of ['README.md', ...files]) {
    const lines = readFileSync(new URL(file, root), 'utf8').split(/\r?\n/)
    let shell = false
    let profile
    for (const [i, line] of lines.entries()) {
      if (/^\s*```/.test(line)) {
        shell = /^\s*```(?:bash|sh|shell|zsh)\s*$/.test(line)
        profile = undefined
      } else if (shell) {
        const marker = /^\s*# ka-profile: (managed|standalone)\s*$/.exec(line)
        if (marker) profile = marker[1]
        if (!/^\s*(?:\$\s+)?ka(?:\s|$)/.test(line)) continue
        assert.doesNotThrow(() => validate(line, profile), file + ':' + (i + 1))
        counts.set(file, (counts.get(file) ?? 0) + 1)
      }
    }
  }
  for (const file of ['README.md', 'docs/KA_CLI_USAGE.md', 'docs/INSTALL.md',
    'docs/zh/INSTALL.md', 'docs/INSTALL_UBUNTU.md']) {
    assert.ok(counts.has(file), 'No shell examples checked in ' + file)
  }
  const total = [...counts.values()].reduce((a, b) => a + b, 0)
  t.diagnostic(total + ' examples in ' + counts.size + ' guides')
})
