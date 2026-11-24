import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile,writeFile,rm,rename,symlink} from 'node:fs/promises'
import {join} from 'node:path'
import {fixture} from '../labs/antigravity-acp/test/daily-fixture.mjs'
import {parseBoard} from '../kb/ops/todo-plan.mjs'
import {todoReview} from '../workshop/ops/runtimes/antigravity/todo-review.mjs'
import {receipts} from '../workshop/ops/runtimes/antigravity/turn-outcome.mjs'

test('review contains the entire delta, rejects stale, truncated, ambiguous and symlinked tasks without touching source',async()=>{
 const f=await fixture(),file=join(f.cwd,'memory/topics/todo.md')
 try{
  const raw=await readFile(file,'utf8'),{tasks:[t],source_hash:expected_hash}=parseBoard(raw)
  const review=(task,hash=expected_hash)=>todoReview(f.cwd,f.ka,{task,expected_hash:hash})
  assert.deepEqual(await review(t),{outcome:'unchanged'})
  const proposed={...t,next_action:'changed',note:'two\nlines'}
  const v=await review(proposed)
  assert.equal(v.target,t.id);assert.equal(v.text,'"next_action": "test" → "changed"\n"note": （未设置） → "two\\nlines"')
  for(const bad of [{...t,title:'x'.repeat(3500)},{...t,id:'nonexistent'},{...t,next_action:'x\u202ey'},{...t,status:'completed'}])assert.deepEqual(await review(bad),{outcome:'invalid'})
  assert.deepEqual(await review(proposed,'0'.repeat(64)),{outcome:'invalid'})
  assert.equal(await readFile(file,'utf8'),raw)
  await rename(file,file+'.source');await symlink(file+'.source',file)
  assert.deepEqual(await review(proposed),{outcome:'invalid'})
  await writeFile(file+'.source',raw+'changed\n')
 }finally{await rm(f.dir,{recursive:true,force:true})}
})

test('truthful turn-local receipts: no acknowledgement from permission, no leaks, no double-report, body survives',()=>{
 const r=receipts()
 assert.equal(r.final('okay').partial,false);assert.match(r.final('').text,/未返回正文/)
 r.add('todo_update','success')
 assert.equal(r.final('正文').text,'正文');assert.match(r.final('').text,/成功回执：更改待办/)
 r.add('private-tool-name','failed');r.add('private-tool-name','failed')
 r.add('command','timeout')
 const p=r.final('partial body',true)
 assert.ok(p.partial);assert.match(p.text,/partial body/);assert.match(p.text,/未完成答复/);assert.match(p.text,/未取得成功回执/);assert.doesNotMatch(p.text,/private-tool/)
 assert.equal(p.text.split('工具操作').length,2)
 assert.equal(receipts().notice,'')
})
