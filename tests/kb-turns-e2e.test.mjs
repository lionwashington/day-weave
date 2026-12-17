import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, symlinkSync, copyFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createRetriever } from '../kb/core/dist/retrieval-index.js'

// The only model substitute in this test: consume real snapshot CLI output,
// persist a synthetic fact and use the real acknowledgement protocol.
const agent = String.raw`
const fs=require('node:fs'), {execFileSync}=require('node:child_process'), assert=require('node:assert/strict')
const root=process.env.KA_HOME
const cli=(...args)=>JSON.parse(execFileSync(process.execPath,[root+'/kb/core/dist/capture-snapshot-cli.js',...args]))
for(const job of JSON.parse(fs.readFileSync(process.argv[2]))){
  const r=cli('read','--job',job)
  assert.match(r.text,/sandbox-query/)
  fs.appendFileSync(root+'/state/attempts','1')
  if(process.env.NO_ACK)continue
  fs.appendFileSync(root+'/memory/topics/fixture.md','\n\nSynthetic retrievalwitness '+r.file+'\n')
  fs.appendFileSync(root+'/memory/conversations/fixture.md','\nSynthetic daily log.\n')
  cli('ack','--job',job,'--topics-json','["fixture"]')
}
`

test('installed ka → mixed turns → background plan → verified retry → incremental FTS5', async t => {
  const root=mkdtempSync(join(tmpdir(),'dw-turns-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const at=(...parts)=>join(root,...parts)
  for(const d of ['config','memory/topics','memory/conversations','state','kb/core','kb/ops','mock'])mkdirSync(at(d),{recursive:true})
  symlinkSync(resolve('shared'),at('shared'))
  symlinkSync(resolve('kb/core/dist'),at('kb/core/dist'))
  for(const name of ['kb.sh','distill-bg.sh','distill-bg-worker.sh','distill-status.sh'])copyFileSync(resolve('kb/ops',name),at('kb/ops',name))
  writeFileSync(at('mock/dispatch.sh'),'distill_runtime_load() { return 0; }\ndistill_runtime_is_retriable() { return 1; }\ndistill_runtime_run() { node "$KA_HOME/mock/agent.cjs" "$CODEX_BATCH" > "$2"; }\n')
  writeFileSync(at('mock/agent.cjs'),agent)
  const config = (mates='alpha, beta', runtime='codex')=>writeFileSync(at('config/config.yaml'),
    'knowledge_base_path: '+JSON.stringify(at('memory'))+'\nstate_dir: '+JSON.stringify(at('state'))+'\nchannels: {capture: [old]}\nkb: {capture: {mates: ['+mates+']}}\ndistiller: {runtime: '+runtime+', max_turns: 2'+(runtime==='cc'?', source: turns':'')+'}\n')
  config()
  const env={PATH:process.env.PATH,KA_HOME:root,KA_DISTILL_RUNTIMES_DIR:at('mock'),KA_CODEX_DISTILL_BATCH_SIZE:'1'}
  function cli(args,code=0,extra={}){
    const r=spawnSync(at('shared/bin/ka'),['kb',...args.split(' ')],{encoding:'utf8',env:{...env,...extra},timeout:15000})
    assert.doesNotMatch(r.stdout+r.stderr,/sandbox-query|synthetic-private/)
    assert.equal(r.status,code,r.stderr+r.stdout)
    return r.stdout
  }
  const status=()=>JSON.parse(cli('capture status --json'))
  const state=()=>JSON.parse(readFileSync(at('state/distill-current.json'),'utf8'))
  async function wait(expected='done'){
    for(let i=0;i<400;i++){
      await delay(75)
      let r
      try { r=state() } catch { continue }
      if(['starting','running'].includes(r.status))continue
      assert.equal(r.status,expected,r.parse_notes)
      return r
    }
    assert.fail('worker timed out')
  }
  function emit(mate,source,session='common',turn='same'){
    const data={mate,source,session,turn,user:'sandbox-query',assistant:'synthetic-private'}
    const r=spawnSync(process.execPath,['--input-type=module','-e',
      'import {recordTurn} from "./kb/core/dist/capture-turn-cli.js";console.log(await recordTurn(JSON.parse(process.argv[1])))',JSON.stringify(data)],
      {cwd:root,env,encoding:'utf8'})
    assert.equal(r.status,0,r.stderr)
    return r.stdout.trim()
  }
  assert.deepEqual(status().warnings,['alpha:unseen','beta:unseen'])
  assert.equal(status().capture_key, 'kb.capture.mates')
  assert.equal(status().capture_compat, 'conflict')
  assert.match(cli('capture status'), /policy: kb\.capture\.mates/)
  assert.equal(emit('other','codex'),'excluded')
  assert.equal(emit('alpha','codex'),'saved')
  assert.equal(emit('alpha','codex'),'duplicate')
  assert.equal(emit('alpha','antigravity'),'saved')
  assert.equal(emit('beta','antigravity'),'saved')
  assert.equal(emit('beta','codex','second'),'saved')
  assert.equal(status().pending,4)
  config('alpha')
  assert.equal(status().pending,2)
  assert.match(cli('distill --dry-run'),/source=turns/)
  assert.equal(existsSync(at('state/distill-current.json')),false)
  cli('distill --background',0,{NO_ACK:'1'})
  assert.equal((await wait('failed')).exit_code,7)
  assert.equal(status().pending,2)
  cli('distill')
  cli('distill',2)
  assert.equal((await wait()).raw_added,2)
  assert.equal(status().pending,0)
  config('alpha, beta','cc')
  cli('distill')
  const result=await wait()
  assert.equal(result.raw_added,2)
  assert.equal(result.turn_batches,2)
  assert.equal(result.runtime,'cc')
  assert.match(cli('distill status'),/verified_batches/)
  assert.equal(status().pending,0)
  cli('distill')
  assert.equal((await wait()).raw_added,0)
  assert.equal(status().inspected,0)
  assert.equal(status().total,4)
  assert.equal(status().acknowledged,4)
  assert.equal(readFileSync(at('state/attempts'),'utf8'),'11111')
  assert.doesNotMatch(readFileSync(at('state/capture-index.json'),'utf8'),/synthetic-private|sandbox-query/)
  rmSync(at('state/capture-index.json'))
  assert.equal(status().pending,0)
  assert.equal(status().inspected,4)
  assert.equal(status().acknowledged,4)
  const kb=createRetriever(at('memory'),{retrieval:{mode:'fts5'}})
  await kb.reindex()
  assert.equal((await kb.search('retrievalwitness',{maxResults:1}))[0]?.path,'topics/fixture.md')
  assert.deepEqual(await kb.search('sandbox-query'),[])
  assert.equal(readdirSync(at('memory/raw')).filter(f=>f.endsWith('.md')).length,4)
  assert.equal(existsSync(at('state/codex-app-servers/main.thread')),false)
})
