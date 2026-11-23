import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('Antigravity switch isolates legacy native arguments and remembers per-runtime, per-mate models',()=>{
  const dir=mkdtempSync(join(tmpdir(),'config-mixed-')),work=join(dir,'shared');mkdirSync(work)
  try{
    const cfg=join(dir,'workshop.yaml'),state=join(dir,'state'),prefs=join(state,'mate-runtimes');mkdirSync(prefs,{recursive:true})
    writeFileSync(cfg,['session: lab','runtime: codex','models:','  codex: gpt-default','  antigravity: gemini-default','mates:',
      '  - name: a','    cwd: '+work,'    models:','      antigravity: gemini-personal','    args:','      - --sandbox','      - workspace-write','      - --model','      - gpt-legacy',
      '  - name: b','    cwd: '+work,'    runtime: antigravity'].join('\n'))
    const parse=()=>execFileSync('bash',[fileURLToPath(new URL('../workshop/ops/yaml-parse.sh',import.meta.url)),cfg],{env:{...process.env,KA_STATE_DIR:state},encoding:'utf8'})
    const put=(runtime,models)=>writeFileSync(join(prefs,'a.json'),JSON.stringify({v:1,cwd:work,base:'codex',runtime,models}))
    put('antigravity',{});let out=parse();assert.ok(out.includes('mate_args\ta\t--model|gemini-personal'));assert.ok(!out.includes('--sandbox'));assert.ok(out.includes('mate_args\tb\t--model|gemini-default'))
    put('antigravity',{antigravity:'gemini-new'});assert.ok(parse().includes('mate_args\ta\t--model|gemini-new'))
    put('codex',{});assert.ok(parse().includes('mate_args\ta\t--sandbox|workspace-write|--model|gpt-legacy'))
    put('codex',{codex:'gpt-new'});out=parse();assert.ok(out.includes('mate_args\ta\t--sandbox|workspace-write|--model|gpt-new'));assert.ok(!out.includes('gpt-legacy'))
  }finally{rmSync(dir,{recursive:true,force:true})}
})

test('runtime defaults remain isolated and explicit mate arguments win', () => {
  const root = mkdtempSync(join(tmpdir(), 'ka-model-config-'))
  try {
    const config = join(root, 'workshop.yaml')
    writeFileSync(config, `session: test
runtime: codex
models:
  cc: synthetic-claude
  codex: synthetic-codex
mates:
  - name: a
    cwd: /tmp
    args:
      - resume latest
  - name: b
    cwd: /tmp
    runtime: cc
  - name: c
    cwd: /tmp
    model: custom-model
  - name: d
    cwd: /tmp
    model: ignored-model
    args:
      - --model=explicit-model
`)
    const parser = fileURLToPath(new URL('../workshop/ops/yaml-parse.sh', import.meta.url))
    const output = execFileSync('bash', [parser, config], { encoding: 'utf8' })
    assert.match(output, /mate_args\ta\tresume latest\|--model\|synthetic-codex/)
    assert.match(output, /mate_args\tb\t--model\|synthetic-claude/)
    assert.match(output, /mate_args\tc\t--model\|custom-model/)
    assert.match(output, /mate_args\td\t--model=explicit-model/)
    assert.doesNotMatch(output, /ignored-model/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
