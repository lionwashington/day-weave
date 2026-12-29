import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {peerReplyGrant} from '../workshop/ops/runtimes/antigravity/peer-reply.mjs'
import {parsePolicy} from '../workshop/ops/runtimes/antigravity/tool-gateway.mjs'
const policy=parsePolicy({version:1,peerReplies:{reader:['editor']}})
const request={policy,mate:'reader',caller:'editor'},args={target:'editor',text:'Review complete.'}
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'peer-return-')), socket=join(dir,'mux')
  const tm=(...args)=>execFileSync('tmux',['-S',socket,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  const prev={TMUX:process.env.TMUX,TMUX_PANE:process.env.TMUX_PANE}
  t.after(()=>{
    for(const [k,v] of Object.entries(prev))if(v===undefined)delete process.env[k];else process.env[k]=v
    try{tm('kill-server')}catch{}
    rmSync(dir,{recursive:true,force:true})
  })
  const pane=(name,session='team',newSession=false)=>{
    const id=tm(...(newSession?['new-session','-s',session]:['new-window','-t',session]),'-dP','-F','#{pane_id}','sleep','60')
    tm('set-option','-p','-t',id,'@ka_channel',name)
    return id
  }
  const self=pane('reader','team',true),sender=pane('editor')
  process.env.TMUX=socket+',0,0'
  process.env.TMUX_PANE=self
  return {tm,pane,self,sender}
}
const normal=parsePolicy({version:1})
test('same Workshop is the default, independent of Shell; restrictions remain opt-in',async t=>{
  fixture(t)
  assert.equal(normal.peerShell,false)
  assert.equal(normal.peerReplies,'workshop')
  for(const p of [normal,parsePolicy({version:1,peerReplies:'workshop'}),policy]){
    const grant=await peerReplyGrant({...request,policy:p})
    assert.equal(grant.target,'editor')
    assert.equal(await grant.claim('send_to_channel',args),true)
  }
  for(const rules of [{},{other:['editor']},{reader:[]},{reader:['other']}]){
    assert.equal(await peerReplyGrant({...request,policy:parsePolicy({version:1,peerReplies:rules})}),null)
  }
  for(const p of [{caller:undefined},{caller:'all'},{caller:'reader'},{caller:'other'},{mate:'editor',caller:'reader'},
    {policy:{permissions:'codex'}},{policy:{...normal,permissions:'review'}}])assert.equal(await peerReplyGrant({...request,...p}),null)
  for(const routes of ['all',true,{reader:['all']},{all:['editor']},{reader:['#3']}])assert.throws(()=>parsePolicy({version:1,peerReplies:routes}))
})
test('one bounded outbound attempt; no other tool, target or broadcast gains authority',async t=>{
  fixture(t)
  const g=await peerReplyGrant({...request,policy:normal})
  for(const target of ['all','reader','third','#3','Editor'])assert.equal(await g.claim('send_to_channel',{...args,target}),null)
  for(const tool of ['reply','gmail_send','todo_update'])assert.equal(await g.claim(tool,args),null)
  for(const invalid of [{text:''},{text:'abc\u0000'},{text:'x'.repeat(3001)},{extra:true}])assert.equal(await g.claim('send_to_channel',{...args,...invalid}),'invalid')
  assert.deepEqual(await Promise.all([g.claim('send_to_channel',args),g.claim('send_to_channel',args)]),[true,'already_attempted'])
  assert.equal(await g.claim('send_to_channel',{...args,text:'another'}),'already_attempted')
  assert.equal(await (await peerReplyGrant(request)).claim('send_to_channel',args),true)
})
test('wrong receiver, duplicate labels, split Workshops, missing or replaced sender fail closed',async t=>{
  const {tm,pane,self,sender}=fixture(t)
  const open=()=>peerReplyGrant({...request,policy:normal})
  const grant=await open()
  delete process.env.TMUX_PANE
  assert.equal(await open(),null)
  process.env.TMUX_PANE=sender
  assert.equal(await open(),null)
  process.env.TMUX_PANE=self
  const other=pane('editor','separate',true)
  assert.equal(await open(),null)
  tm('kill-pane','-t',sender)
  assert.equal(await open(),null)
  assert.equal(await peerReplyGrant(request),null)
  tm('kill-pane','-t',other)
  assert.equal(await open(),null)
  pane('editor')
  assert.equal(await grant.claim('send_to_channel',args),'disconnected')
  assert.equal(await (await open()).claim('send_to_channel',args),true)
})
