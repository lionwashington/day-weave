import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'node:test'

const roots = []
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true })
})

function runHook(hook, input, env) {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const child = spawn(process.execPath, [hook], { env: { ...process.env, ...env } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({
      code,
      signal,
      stdout,
      stderr,
      elapsedMs: performance.now() - started,
    }))
    child.stdin.end(JSON.stringify(input))
  })
}

test('built Stop hook incrementally captures a tail turn and emits JSON stdout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ka-codex-hook-e2e-'))
  roots.push(root)
  const configDir = join(root, 'config')
  const kbDir = join(root, 'kb')
  const stateDir = join(root, 'state')
  const rawDir = join(kbDir, 'raw')
  mkdirSync(configDir, { recursive: true })
  mkdirSync(rawDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  for (let i = 0; i < 1_500; i++) {
    writeFileSync(join(rawDir, `2026-01-01-unrelated-${i}.md`), '---\nsession_id: unrelated\n---\n')
  }
  writeFileSync(join(configDir, 'config.yaml'), [
    `knowledge_base_path: ${JSON.stringify(kbDir)}`,
    `state_dir: ${JSON.stringify(stateDir)}`,
    'channels:',
    '  capture:',
    '    - main',
    '',
  ].join('\n'))

  const rollout = join(root, 'rollout.jsonl')
  writeFileSync(rollout, '')
  truncateSync(rollout, 96 * 1024 * 1024)
  const records = [
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'old' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'e2e-turn' } },
    { timestamp: '2026-09-01T00:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'Synthetic E2E question' } },
    { timestamp: '2026-09-01T00:00:01Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Synthetic E2E answer' } },
  ]
  appendFileSync(rollout, `\n${records.map(record => JSON.stringify(record)).join('\n')}\n`)

  const here = dirname(fileURLToPath(import.meta.url))
  const hook = join(here, '..', 'dist', 'hooks', 'capture-hook.js')
  const result = await runHook(hook, {
    session_id: 'synthetic-session',
    turn_id: 'e2e-turn',
    transcript_path: rollout,
    cwd: '/synthetic/workspace',
    hook_event_name: 'Stop',
  }, { KA_HOME: root, KA_CHANNEL: 'main', KA_CONFIG_DIR: configDir,
    KA_CONFIG: join(configDir, 'config.yaml'), KA_STATE_DIR: stateDir })

  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.signal, null)
  assert.deepEqual(JSON.parse(result.stdout), {})
  assert.ok(result.elapsedMs < 3_000, `hook took ${result.elapsedMs.toFixed(0)}ms`)
  const files = readdirSync(rawDir)
  assert.equal(files.length, 1_501, `stderr: ${result.stderr}`)
  const captured = files.find(file => !file.includes('unrelated'))
  assert.ok(captured)
  const saved = readFileSync(join(rawDir, captured), 'utf8')
  assert.match(saved, /Synthetic E2E question/)
  assert.match(saved, /Synthetic E2E answer/)
  const read = Number(saved.match(/rollout_bytes_read:\s*(\d+)/)?.[1])
  assert.ok(read > 0 && read < 256 * 1024, `unexpected bytes read: ${read}`)
})

test('Stop and audited reader accept response-only turns; mixed encodings do not duplicate or leak context', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ka-codex-formats-'))
  roots.push(root)
  const config = join(root, 'config.yaml')
  writeFileSync(config, [
    'knowledge_base_path: ' + JSON.stringify(root),
    'state_dir: ' + JSON.stringify(root),
    'channels: {capture: [alpha]}',
  ].join('\n'))
  const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist')
  const file = join(root, 'rollout.jsonl')
  const event = (type, turn_id, message, phase) => ({type:'event_msg', payload:{type, turn_id, message, phase}})
  const item = (role, text, phase) => ({type:'response_item', payload:{type:'message', role, phase,
    content:[{type:role === 'user'?'input_text':'output_text', text}, {type:'input_image', image_url:'OMIT-media'}]}})
  const records = [
    item('user','OMIT-before'),
    event('task_started','A'),
    item('user','# AGENTS.md instructions for OMIT-instructions'),
    item('user','<environment_context>OMIT-env</environment_context>'),
    item('developer','OMIT-dev'), item('user','sample question\n\nLocal attachment path: OMIT-path'),
    item('assistant','OMIT-progress','commentary'), event('agent_message','A','OMIT-event-progress','commentary'),
    {type:'response_item',payload:{type:'function_call_output',output:'OMIT-tool'}},
    item('assistant','sample answer','final_answer'),
    event('task_complete','A'),
    event('task_started','B'), event('user_message','B','sample question'),
    item('user','OMIT-duplicate'), item('assistant','second answer','final_answer'),
    event('agent_message','B','second answer'), event('task_complete','B'),
  ]
  writeFileSync(file, records.map(r=>JSON.stringify(r)).join('\n')+'\n')
  const result = await runHook(join(dist,'hooks','capture-hook.js'), {
    session_id:'test',turn_id:'A',transcript_path:file,hook_event_name:'Stop',cwd:root,
  }, {KA_HOME:root,KA_CONFIG_DIR:root,KA_STATE_DIR:root,KA_CONFIG:config,KA_CHANNEL:'alpha'})
  assert.equal(result.code,0,result.stderr)
  assert.deepEqual(JSON.parse(result.stdout),{})
  const raw = join(root,'raw')
  const [saved] = readdirSync(raw)
  const content = readFileSync(join(raw,saved),'utf8')
  assert.match(content,/sample question\n\n## Assistant\n\nsample answer/)
  assert.doesNotMatch(content,/OMIT|second answer/)
  // Match core-cli installation: only the renamed JS and ESM boundary ship.
  const reader = join(root,'codex-rollout-reader-cli.js')
  copyFileSync(join(dist,'rollout-reader-cli.js'), reader)
  writeFileSync(join(root,'package.json'), '{"type":"module"}')
  const audit = JSON.parse(execFileSync(process.execPath, [reader,
    '--jsonl',file,'--format','json'], {encoding:'utf8'}))
  assert.deepEqual(audit.messages.map(m=>m.content),['sample question','sample answer','sample question','second answer'])
})
