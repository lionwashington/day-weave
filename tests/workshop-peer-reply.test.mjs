import test from 'node:test'
import assert from 'node:assert/strict'
import {peerReplyGrant} from '../workshop/ops/runtimes/antigravity/peer-reply.mjs'
import {parsePolicy} from '../workshop/ops/runtimes/antigravity/tool-gateway.mjs'
const policy=parsePolicy({version:1,peerReplies:{reader:['editor']}})
const request={policy,mate:'reader',caller:'editor'},args={target:'editor',text:'Review complete.'}
test('only the configured direction of a verified codex-mode turn gets a return address',()=>{
  for(const p of [{caller:undefined},{caller:'all'},{caller:'reader'},{caller:'other'},{mate:'editor',caller:'reader'},
    {policy:{permissions:'codex'}},{policy:{...policy,permissions:'review'}}])assert.equal(peerReplyGrant({...request,...p}),null)
  for(const routes of [{reader:['all']},{all:['editor']},{reader:['#3']}])assert.throws(()=>parsePolicy({version:1,peerReplies:routes}))
})
test('one bounded outbound attempt; no other tool, target or broadcast gains authority',()=>{
  const g=peerReplyGrant(request)
  for(const target of ['all','reader','third','#3','Editor'])assert.equal(g.claim('send_to_channel',{...args,target}),null)
  for(const tool of ['reply','gmail_send','todo_update'])assert.equal(g.claim(tool,args),null)
  for(const invalid of [{text:''},{text:'abc\u0000'},{text:'x'.repeat(3001)},{extra:true}])assert.equal(g.claim('send_to_channel',{...args,...invalid}),'invalid')
  assert.equal(g.claim('send_to_channel',args),true)
  assert.equal(g.claim('send_to_channel',{...args,text:'another'}),'already_attempted')
  assert.equal(peerReplyGrant(request).claim('send_to_channel',args),true)
})
