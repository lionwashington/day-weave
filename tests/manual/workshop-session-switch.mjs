#!/usr/bin/env node
// Real Codex + tmux + Channel, isolated homes/socket/ports and a loopback model.
// No account credentials, production services, or paid model calls.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const mixed=process.argv.includes('--mixed')
const dual=process.env.KA_DUAL_SUBSCRIPTION==='1'
if(dual&&(!mixed||process.env.KA_LIVE_AGY!=='1'))throw Error('dual test requires both isolated provider gateways')
if(mixed&&process.env.KA_TEST_SANDBOX!=='1')throw Error('run the mixed E2E inside the offline mount/network namespace')
const root = mkdtempSync(join(tmpdir(), 'workshop-rotation-e2e-'))
const runtime = join(root, 'runtime'), home = join(root, 'home'), cwd = process.env.KA_LIVE_AGY==='1'?'/work':join(root,'shared')
mkdirSync(home); mkdirSync(cwd,{recursive:true})
const socket = `rotation-test-${process.pid}`
const wrapper = join(root, 'tmux')
writeFileSync(wrapper, `#!/bin/sh\nexec tmux -L '${socket}' "$@"\n`, { mode: 0o755 })
const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: join(root, 'codex'), TERM: 'xterm-256color', LANG: 'C.UTF-8',
  KA_HOME: runtime, KA_STATE_DIR: join(runtime, 'state'), KA_CONFIG_DIR: join(runtime, 'config'),
  KA_CONFIG: join(runtime, 'config/config.yaml'), OPS_CONFIG: join(runtime, 'config/workshop.yaml'), TMUX_BIN: wrapper }
// The in-process daemon must use the same isolated configuration as its
// children, including inbox selection at module load and HTTP auth at startup.
Object.assign(process.env,{KA_HOME:runtime,KA_CONFIG_DIR:env.KA_CONFIG_DIR,KA_CONFIG:env.KA_CONFIG,KA_STATE_DIR:env.KA_STATE_DIR})
const {CodexRuntimeManager}=await import('../../channels/core/src/codex/runtime-manager.ts')
const {createHttpApp}=await import('../../channels/core/src/http.ts')
const {runtimeTargetOf}=await import('../../channels/core/src/targets.ts')
if(dual){
 env.CODEX_HOME='/home/lab/.codex'
 for(const k of ['HTTP_PROXY','HTTPS_PROXY','NO_PROXY','SSL_CERT_FILE'])env[k]=process.env[k]
 const status=spawnSync('codex',['login','status'],{env,encoding:'utf8'})
 if(status.status!==0||!/using ChatGPT/i.test(status.stdout+status.stderr))throw Error('isolated ChatGPT login required')
}
mkdirSync(env.CODEX_HOME,{recursive:true})
if(mixed){
  env.KA_ISOLATED_FIXTURE_TRACE='1'
  env.KA_WITH_ANTIGRAVITY='1';env.npm_config_offline='true';env.npm_config_cache=join(root,'pkg-cache')
  cpSync('/sdk-cache',env.npm_config_cache,{recursive:true})
  process.env.KA_STATE_DIR=env.KA_STATE_DIR
  env.KA_AGY_PROFILE=join(root,'agy-profile');mkdirSync(join(env.KA_AGY_PROFILE,'.gemini/antigravity-cli'),{recursive:true,mode:0o700})
  writeFileSync(join(env.KA_AGY_PROFILE,'.plan-attested'),JSON.stringify({class:'Pro',source:'official CLI statusLine.plan_tier'}))
  writeFileSync(join(env.KA_AGY_PROFILE,'.gemini/antigravity-cli/settings.json'),'{"useG1Credits":false}')
  env.KA_AGY_BIN=join(root,'agy-fixture')
  const peer=process.env.KA_LIVE_AGY==='1'?'python3 /src/labs/antigravity-acp/peer-stdio.py':'/tools/node /src/labs/antigravity-acp/test/fake-acp.mjs host'
  writeFileSync(env.KA_AGY_BIN,'#!/bin/sh\nexec '+peer+'\n',{mode:0o700})
}
let requests = 0
let fileCommand=null,toolOutput=''
const requestedModels = []
const model = createServer(async (req, res) => {
  if (req.method !== 'POST') { res.end(JSON.stringify({ data: [] })); return }
  let body = ''
  for await (const chunk of req) body += chunk
  const payload=JSON.parse(body);requestedModels.push(payload.model)
  requests++
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const id = `synthetic-${requests}`
  let item = { id, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ISOLATED_OK' }] }
  if(mixed&&fileCommand){
    const name=payload.tools?.find(t=>['exec_command','shell_command','shell'].includes(t.name))?.name
    if(!name){res.end();return}
    const cmd=fileCommand;fileCommand=null
    item={id:'fc_'+requests,type:'function_call',name,call_id:'call_'+requests,status:'completed',
      arguments:JSON.stringify(name==='exec_command'?{cmd}:name==='shell_command'?{command:cmd}:{command:['sh','-c',cmd]})}
  }else if(mixed){toolOutput=JSON.stringify(payload.input?.filter(i=>i.type==='function_call_output')||[])}
  for (const event of [
    { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  res.end()
})
await new Promise(resolve => model.listen(0, '127.0.0.1', resolve))
const rendered=[]
const platform = { name: 'telegram', resolveReplyTarget: v => v, isSelf: () => true, startInbound() {},
  send: async (_,s) => {rendered.push(s);return null}, fetchAttachment: async () => '', instructions: () => '', replyToolDescription: '' }
const manager = new CodexRuntimeManager(platform, { platform: 'telegram', bindingsPath: join(root, 'channel/bindings.json'), externalChatId: 'synthetic' })
const channel = createHttpApp(platform, manager).listen(0, '127.0.0.1')
await new Promise(resolve => channel.once('listening', resolve))
const cli = join(runtime, 'workshop/ops/workshop.sh')
async function command(...args) {
  const options = ['start','stop'].includes(args[0]) ? ['--skip-daemon'] : []
  const child = spawn('bash', [cli, ...args, ...options], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b)
  const code = await new Promise(resolve => child.once('exit', resolve))
  assert.equal(code, 0, output.slice(-5000)); return output
}
async function wait(check, ms = 30000) {
  const until = Date.now() + ms
  while (!await check()) { assert.ok(Date.now() < until, 'isolated condition timed out'); await new Promise(r => setTimeout(r, 100)) }
}
const state = name => manager.sessionSwitch(name, 'status')
const turn = (name,content='Synthetic isolated fixture. Say OK.') => runtimeTargetOf(name).deliver({ content, meta: { chat_id: 'synthetic', source: 'telegram' } })
let scenariosPassed = false
try {
  assert.equal(spawnSync('bash', [join(repo, 'install.sh'), '--only', 'ka'], { env, encoding: 'utf8' }).status, 0)
  writeFileSync(env.KA_CONFIG, `channel_kind: telegram\nchannels:\n  telegram:\n    port: ${channel.address().port}\n`)
  writeFileSync(env.OPS_CONFIG, `session: fixture\nruntime: codex\nmodels:\n  codex: probe\nmates:\n  - name: alpha\n    cwd: ${cwd}\n  - name: beta\n    cwd: ${cwd}\n`)
  writeFileSync(join(env.CODEX_HOME, 'config.toml'), `model="probe-next"\nmodel_provider="probe"\n[tui]\nscreen_reader_detection_done=true\n[model_providers.probe]\nname="probe"\nbase_url="http://127.0.0.1:${model.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n`)
  // Isolated, deterministic catalog: no account, remote model discovery or API charges.
  const catalog = join(root, 'model-catalog.json')
  writeFileSync(catalog, JSON.stringify({ models: ['probe', 'probe-next'].map((slug, i) => ({
    slug, display_name: slug, description: 'Synthetic local model', priority: i, visibility: 'list',
    supported_in_api: true, default_reasoning_level: 'medium', supported_reasoning_levels:
      [{ effort: 'medium', description: 'Fixture' }, { effort: 'high', description: 'Fixture' }],
    shell_type: 'shell_command', base_instructions: 'Synthetic test', supports_reasoning_summaries: false,
    support_verbosity: false, default_verbosity: 'low', apply_patch_tool_type: 'freeform',
    truncation_policy: { mode: 'tokens', limit: 10000 }, supports_parallel_tool_calls: false,
    context_window: 100000, experimental_supported_tools: [],
  })) }))
  const configPath = join(env.CODEX_HOME, 'config.toml')
  if(mixed)writeFileSync(configPath,'approval_policy="never"\nsandbox_mode="workspace-write"\n'+readFileSync(configPath,'utf8'))
  writeFileSync(configPath, 'check_for_update_on_startup=false\nmodel_catalog_json=' + JSON.stringify(catalog) + '\n' + readFileSync(configPath, 'utf8'))
  if(dual){
    // Both files live in the disposable namespace. No production config or provider keys.
    writeFileSync(env.OPS_CONFIG,readFileSync(env.OPS_CONFIG,'utf8').replace('codex: probe','codex: gpt-6.2-astra'))
    writeFileSync(configPath,'forced_login_method="chatgpt"\ncheck_for_update_on_startup=false\n[tui]\nscreen_reader_detection_done=true\n')
  }
  await command('start', 'alpha'); await wait(async () => (await state('alpha')).alive)
  await turn('alpha')
  const original = (await state('alpha')).threadId
  // Let the registrar promote the now-persisted first turn.
  await wait(async () => !(manager.targets.get('alpha').registration.allowUnpersistedThread))
  // Change the model *only* in the TUI, then immediately deliver through the
  // existing Channel target. Observe the real outbound Responses request.
  if(!dual)assert.equal(requestedModels.at(-1), 'probe')
  if(mixed){
    const {mixedSwitch}=await import('./workshop-mixed-scenarios.mjs')
    await mixedSwitch({cwd,env,original,command,wait,state,turn,manager,channel,runtimeTargetOf,wrapper,
      setShell:cmd=>{fileCommand=cmd},getOutput:()=>toolOutput,dual,rendered})
  }else{
  const keys = (...args) => {
    const r = spawnSync(wrapper, ['send-keys', '-t', 'fixture:0', ...args], { env, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  const screen = () => spawnSync(wrapper, ['capture-pane', '-p', '-t', 'fixture:0'], { env, encoding: 'utf8' }).stdout
  const untilScreen = async pattern => {
    try { await wait(() => pattern.test(screen()), 8000) }
    catch { throw new Error('Expected ' + pattern + ' in isolated pane:\n' + screen()) }
  }
  const entry = manager.targets.get('alpha')
  const originalConfig = readFileSync(configPath, 'utf8')
  keys('-l', '/model'); await new Promise(r => setTimeout(r, 200)); keys('Enter')
  await untilScreen(/Select Model and Effort/i)
  assert.match(screen(), /›\s*1\. probe\b/)
  assert.match(screen(), /2\. probe-next\b/)
  keys('Down', 'Enter')
  await untilScreen(/Reasoning Level for probe-next/i)
  keys('s') // session only, not a new default
  await untilScreen(/Model changed to probe-next/i)
  const count = requestedModels.length
  await turn('alpha')
  assert.deepEqual(requestedModels.slice(count), ['probe-next'])
  assert.equal((await state('alpha')).threadId, original)
  assert.equal(manager.targets.get('alpha'), entry)
  assert.equal(readFileSync(configPath, 'utf8'), originalConfig)
  console.log(JSON.stringify({ scenario: 'live-tui-model-to-channel', sameThread: true, model: requestedModels.at(-1), passed: true }))
  const before = requests
  await command('new-session', 'beta')
  const beta = (await state('beta')).threadId
  assert.notEqual(beta, original)
  assert.equal((await state('alpha')).threadId, original)
  assert.equal(requests, before, 'switch must not call model')
  console.log(JSON.stringify({ scenario: 'same-cwd-switch', passed: true, noModelCall: true, siblingUnchanged: true }))
  // Empty sessions have no rollout: restart must create only an empty replacement,
  // never resume alpha merely because it is the latest same-cwd persisted thread.
  await command('stop', 'beta'); await command('start', 'beta')
  await wait(async () => (await state('beta')).alive)
  assert.notEqual((await state('beta')).threadId, original)
  await turn('beta')
  await wait(async () => !(manager.targets.get('beta').registration.allowUnpersistedThread))
  const persisted = (await state('beta')).threadId
  await command('stop', 'beta'); await command('start', 'beta')
  await wait(async () => (await state('beta')).alive)
  assert.equal((await state('beta')).threadId, persisted)
  assert.equal((await state('alpha')).threadId, original)
  const binding = JSON.parse(readFileSync(join(env.KA_STATE_DIR, 'codex-app-servers/beta.session.json')))
  assert.equal(binding.threadId, persisted)
  console.log(JSON.stringify({ scenario: 'empty-and-persisted-restart', passed: true, sameCwdIsolated: true }))
  }
  scenariosPassed = true
} finally {
  let stopError
  for (const name of ['alpha', 'beta']) {
    // An earlier assertion may have failed before this mate even started.
    // Always release the isolated server and preserve the original failure.
    try { await command('stop', name) } catch (e) { stopError ??= e }
  }
  spawnSync(wrapper, ['kill-server'], { env })
  await manager.stop()
  channel.closeAllConnections(); await new Promise(resolve => channel.close(resolve))
  model.closeAllConnections(); await new Promise(resolve => model.close(resolve))
  rmSync(root, { recursive: true, force: true })
  if (scenariosPassed && stopError) throw stopError
}
