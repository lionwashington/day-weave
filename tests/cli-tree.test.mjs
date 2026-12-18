import assert from 'node:assert/strict'
import { test } from 'node:test'
import { program, pathOf, select, parseLeaf } from '../shared/cli/dist/ka.mjs'

function parse(args, managed = true) {
  const { current, tokens, help } = select(program(managed), args)
  assert.equal(help, false)
  return parseLeaf(current, tokens)
}

test('every topic and alias resolves its own help without running a backend', () => {
  for (const managed of [true, false]) {
    const tree = program(managed)
    function visit(cmd) {
      const path = pathOf(cmd)
      for (const argv of [['help', ...path], [...path, '--help'], [...path, '-h'], [...path, 'help']]) {
        const result = select(tree, argv)
        assert.equal(result.help, true)
        assert.equal(result.current, cmd)
      }
      for (const alias of cmd.aliases()) {
        assert.equal(select(tree, [...path.slice(0, -1), alias, '-h']).current, cmd)
      }
      for (const child of cmd.commands) visit(child)
    }
    visit(tree)
  }
})

test('default commands and native runtime selectors preserve semantics', () => {
  assert.deepEqual(parse(['channel']).path, ['channel', 'status'])
  assert.deepEqual(parse(['services']).path, ['services', 'status'])
  assert.deepEqual(parse(['workshop', '--dry-run']).path, ['workshop', 'start'])
  assert.deepEqual(parse(['workshop', 'remove', 'example', '-y']).path, ['workshop', 'remove-mate'])
  const switcher = parse(['workshop', 'switch-runtime', 'example', 'codex', '--model=demo', '--dry-run'])
  assert.deepEqual(switcher.operands, ['example', 'codex'])
  assert.deepEqual(switcher.opts, { model: 'demo', dryRun: true })
  assert.deepEqual(parse(['kb', 'distill', 'status', '--json']).path, ['kb', 'distill', 'status'])
  assert.deepEqual(parse(['kb', 'capture', 'status', '--json']).path, ['kb', 'capture', 'status'])
  assert.deepEqual(parse(['workshop', 'poke', 'demo', 'a b', 'Enter']).operands, ['demo', 'a b', 'Enter'])
})

test('reject invalid nested commands and duplicate options without reinterpreting parent actions', () => {
  for (const example of [
    'kb distill --background status', 'kb distill --dry-run status --json',
    'kb distill --session-id other', 'kb capture status --execute', 'kb capture status --json --json',
    'kb distill bad --help', 'help channel missing', 'workshop --all --all',
    'kb reindex --mode fts5 --mode all', 'services stop --', 'cron history demo --limit 101',
    'workshop switch-runtime demo unknown', 'channel hook-report --hours 3 --since today',
  ]) assert.throws(() => parse(example.split(' ')), { code: /^commander\./ }, example)
})

test('scheduler grammar follows the host; only environment entries repeat', () => {
  const args = ['cron', 'add', '--name', 'example', '--command', 'echo example', '--schedule',
    'daily 12:00', '--env', 'ALPHA=two words', '--env', 'BETA=']
  for (const managed of [true, false]) {
    assert.deepEqual(parse(args, managed).opts.env, ['ALPHA=two words', 'BETA='])
    assert.throws(() => parse([...args, '--name', 'second'], managed))
    const prompt = [...args, '--kind', 'inject-prompt', '--mate', 'alpha']
    assert.throws(() => parse([...args, '--kind', 'inject-prompt'], managed))
    assert.throws(() => parse([...args, '--mate', 'alpha'], managed))
    assert.throws(() => parse([...args, '--kind', 'shell', '--mate', 'alpha'], managed))
    assert.throws(() => parse([...args, '--kind', 'inject-prompt', '--mate', 'bad/path'], managed))
    assert.equal(parse(prompt, managed).opts.mate, 'alpha')
    assert.throws(() => parse([...prompt, '--mate', 'beta'], managed))
  }
  assert.throws(() => parse(['cron', 'install']))
  assert.equal(parse(['cron', 'report', '--json']).opts.json, true)
  assert.throws(() => parse(['cron', 'report', '--execute']))
  assert.throws(() => parse(['cron', 'report'], false))
  assert.equal(parse(['cron', 'update', 'brief', '--mate', 'beta']).opts.mate, 'beta')
  assert.throws(() => parse(['cron', 'remove', 'example', '--execute'], false))
  assert.deepEqual(parse(['cron', 'install', '--only', 'example'], false).opts, { only: 'example' })
  assert.equal(parse(['cron', 'remove', 'example', '--execute']).opts.execute, true)
})
