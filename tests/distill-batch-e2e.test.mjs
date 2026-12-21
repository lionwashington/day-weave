import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'

// Synthetic Codex wire peer only: production shell adapter, bundled CLI, real
// Markdown, plan lock, snapshot verifier, progress and stats all run locally.
const peer=String.raw`#!/usr/bin/env node
const fs=require('fs'),assert=require('assert/strict')
const args=process.argv.slice(2), state=process.env.KA_HOME+'/state/'
if(args[0]==='mcp'){
  console.log('[{"name":"example_mcp","enabled":true}]')
  process.exit()
}
assert.equal(args[0],'exec')
assert.equal(args.at(-1),'-')
assert.equal(args[args.indexOf('--sandbox')+1],'read-only')
assert(!args.some(x=>x.includes('reasoning')||x.includes('dangerously')||x.includes('PRIVATE_FIXTURE')))
assert(args.includes('mcp_servers.example_mcp.enabled=false'))
assert.equal(JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema')+1])).additionalProperties,false)
const prompt=fs.readFileSync(0,'utf8')
const {records,context}=JSON.parse(prompt.slice(prompt.indexOf('\n')+1))
assert(context.some(c=>c.topic==='garden'))
assert(!prompt.includes('Unrelated cartography'))
fs.appendFileSync(state+'attempts',records.length+'\n')
if(process.env.SIMULATE==='retry'&&!fs.existsSync(state+'retry')){
  fs.writeFileSync(state+'retry','1')
  console.log(JSON.stringify({type:'error',message:'temporarily unavailable PRIVATE_FIXTURE'}))
  process.exit(1)
}
if(process.env.SIMULATE==='missing')records.pop()
if(process.env.SIMULATE==='retry')console.log(JSON.stringify({type:'error',message:'Reconnecting... 2/5 (broken stream)'}))
if(process.env.SIMULATE==='fatal')console.log(JSON.stringify({type:'error',message:'authentication failed'}))
const rows=records.map(({id,text,repair})=>{
  assert(text.includes('PRIVATE_FIXTURE'))
  if(process.env.SIMULATE==='repair-evidence'){
    if(!repair)return {id,notes:[{kind:'known',topic:'garden',detail:'NO_QUOTE_FIXTURE',brief:'Trial',anchor:'events'}]}
    assert.match(repair,/exact supporting quote.*only kind review/)
    assert(!prompt.includes('NO_QUOTE_FIXTURE'))
    return {id,notes:[{kind:'review',topic:'',detail:'Check the planting dates',brief:'Trial',anchor:'events'}]}
  }
  if (process.env.SIMULATE==='one-bad' && text.includes('PRIVATE_FIXTURE 2'))
    return {id,notes:[{topic:'',kind:'noise',detail:'PRIVATE_FIXTURE',brief:'Trial',anchor:'events'}]}
  return {id,notes:[{topic:'garden',kind:'fact',detail:'Water the garden',brief:'Trial',anchor:'events'}]}
})
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({rows})}}))
if(process.env.SIMULATE==='lost')console.log(JSON.stringify({type:'error',message:'Reconnecting... 4/5'}))
console.log(JSON.stringify({type:'turn.completed'}))
`

test('Codex batch worker: missing output, bounded retry, privacy, one writer, idempotent rerun',t=>{
  const root=mkdtempSync(join(tmpdir(),'batch-e2e-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const at=file=>join(root,file)
  const read=f=>readFileSync(at(f),'utf8')
  for(const d of ['state','config','memory/raw','memory/topics','bin','kb/core/dist','kb/ops']) mkdirSync(at(d),{recursive:true})
  cpSync(resolve('kb/ops/distill-runtimes'),at('kb/ops/distill-runtimes'),{recursive:true})
  for(const name of ['config','distill-batch','capture-snapshot','distill-result-parser','capture-turn'])
    cpSync(resolve('kb/core/dist/'+name+'-cli.js'),at('kb/core/dist/'+name+'-cli.js'))
  writeFileSync(at('kb/core/dist/package.json'),'{"type":"module"}')
  writeFileSync(at('bin/codex'),peer,{mode:0o700})
  writeFileSync(at('config/config.yaml'),'knowledge_base_path: '+at('memory')+'\nstate_dir: '+at('state')+
    '\nchannels: {capture: [alpha]}\ndistiller: {runtime: codex, batch_size: 2, parallelism: 2}\n')
  writeFileSync(at('memory/topics/garden.md'),'# Garden\n')
  writeFileSync(at('memory/topics/other.md'),'Unrelated cartography\n')
  const env={PATH:at('bin')+':'+process.env.PATH,KA_HOME:root,KA_DISTILL_RUNTIME:'codex',KA_DISTILL_RETRY_BASE_SEC:'0'}
  for(let i=0;i<4;i++) writeFileSync(at('memory/raw/'+i+'.md'),
    '---\nid: row-'+i+'\nsource: codex\ntimestamp: 2025-01-01T12:00:00Z\ndistilled: false\nmetadata: {codex_session_id: test, rollout_end_offset: 10}\n---\n## User\n\nGarden PRIVATE_FIXTURE '+i+'\n')
  function run(mode='',expected=0,source='legacy'){
    writeFileSync(at('state/status.json'),'{}')
    const r=spawnSync('bash',[resolve('kb/ops/distill-bg-worker.sh'),'--jsonl',at('unused.jsonl'),
      '--session-id','test','--snapshot-offset','90','--snapshot-count','4',
      '--log-path',at('state/log'),'--status-file',at('state/status.json'),'--workspace-cwd',root],
      {env:{...env,SIMULATE:mode,KA_DISTILL_SOURCE:source},encoding:'utf8',timeout:60000})
    const log=read('state/log')
    assert.doesNotMatch(log+r.stderr+r.stdout+read('state/status.json'),/PRIVATE_FIXTURE/)
    assert.equal(r.status,expected,r.stderr+log)
    return JSON.parse(read('state/status.json'))
  }
  assert.equal(run('missing',7).status,'failed')
  assert.deepEqual(read('state/attempts').trim().split('\n').map(Number).sort(),[1,1,1,1,2,2])
  assert.equal(read('memory/topics/garden.md'),'# Garden\n')
  assert.doesNotMatch(read('state/distill-last-failure.json'),/PRIVATE_FIXTURE/)
  assert.equal(run('fatal',7).status,'failed')
  env.KA_DISTILL_MAX_ATTEMPTS='1'
  assert.equal(run('lost',7).status,'failed')
  delete env.KA_DISTILL_MAX_ATTEMPTS
  assert.equal(read('memory/topics/garden.md'),'# Garden\n')
  const result=run('retry')
  assert.equal(result.status,'done')
  assert.equal(result.raw_added,4)
  assert.equal(result.codex_batches,2)
  assert.equal(result.progress.acknowledged,4)
  assert.equal(read('state/attempts').trim().split('\n').length,13)
  const doc=read('memory/topics/garden.md')
  assert.equal(doc.match(/Water the garden/g).length,1)
  assert.equal(doc.match(/\[\[/g).length,4)
  assert.equal(run().raw_added,0)
  assert.equal(read('memory/topics/garden.md'),doc)
  for(const source of ['antigravity','codex']){
    const r=spawnSync(process.execPath,['--input-type=module','-e',
      'import {recordTurn} from "./kb/core/dist/capture-turn-cli.js";console.log(await recordTurn(JSON.parse(process.argv[1])))',
      JSON.stringify({mate:'alpha',source,session:'test',turn:'same',user:'Garden PRIVATE_FIXTURE',assistant:'Trial'})],
      {cwd:root,env,encoding:'utf8'})
    assert.equal(r.stdout.trim(),'saved',r.stderr)
  }
  const mixed=run('',0,'turns')
  assert.equal(mixed.turn_batches,1)
  assert.equal(mixed.progress.acknowledged,2)
  assert.equal(mixed.raw_added,2)
  assert.equal(readdirSync(at('memory/raw')).filter(x=>x.endsWith('.md')).length,6)
  for(let i=0;i<6;i++) writeFileSync(at('memory/raw/lane-'+i+'.md'),
    '---\nid: lane-'+i+'\nsource: codex\ntimestamp: 2025-01-02T12:00:00Z\ndistilled: false\nmetadata: {codex_session_id: test, rollout_end_offset: 20}\n---\n## User\n\nGarden PRIVATE_FIXTURE '+i+'\n')
  env.KA_CODEX_DISTILL_PARALLEL='3'
  const partial=run('one-bad',7)
  assert.equal(partial.status,'failed')
  assert.equal(partial.progress.acknowledged,5)
  assert.equal(partial.progress.isolated,1)
  assert.deepEqual(partial.progress.lanes.map(l=>l.phase),['written','partial','written'])
  assert.equal(partial.progress.lanes[1].issue,'noise')
  assert.match(read('state/log'),/partial:1\/2:2:noise/)
  assert.doesNotMatch(read('state/distill-last-failure.json'),/PRIVATE_FIXTURE/)
  assert.doesNotMatch(read('memory/topics/garden.md'),/\[\[lane-2\]\]/)
  const last=run()
  assert.equal(last.raw_added,1)
  assert.equal(last.progress.total,1)
  assert.equal(read('memory/topics/garden.md').match(/\[\[lane-\d\]\]/g).length,6)
  const prior=read('memory/topics/garden.md')
  writeFileSync(at('memory/raw/review.md'),
    '---\nid: review\nsource: codex\ntimestamp: 2025-01-03T12:00:00Z\ndistilled: false\nmetadata: {codex_session_id: test, rollout_end_offset: 30}\n---\n## User\n\nGarden PRIVATE_FIXTURE\n')
  const fixed=run('repair-evidence')
  assert.equal(fixed.progress.retries,1)
  assert.equal(fixed.progress.reviews,1)
  assert.equal(fixed.raw_added,1)
  assert.equal(read('memory/topics/garden.md'),prior)
  assert.match(read('memory/pending-topics/2025-01-03-review.md'),/Check the planting dates/)
  assert.doesNotMatch(read('state/log'),/NO_QUOTE_FIXTURE/)
})
