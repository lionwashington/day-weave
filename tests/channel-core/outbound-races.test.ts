import './fixtures/isolated-channel.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {TurnFiles} from '../../channels/core/src/outbound.ts'
import {CodexChannelTarget} from '../../channels/core/src/codex/channel-target.ts'
import {CodexRuntimeManager} from '../../channels/core/src/codex/runtime-manager.ts'
import {counters} from '../../channels/core/src/counters.ts'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

const source={content:'synthetic',meta:{chat_id:'owner',message_id:'m'}}

for (const via of ['item','turn','image-only','failed-with-explanation']) {
  test('Codex keeps progress separate from '+via+' completion without turn/started',async t=>{
    const cwd=mkdtempSync(join(tmpdir(),'outbound-final-'))
    t.after(()=>rmSync(cwd,{recursive:true,force:true}))
    const events:any[]=[]
    const client:any=new EventEmitter()
    client.running=true
    const notify=(method:string,rest:object)=>client.emit('notification',{method,params:{threadId:'fixture',turnId:'current',...rest}})
    client.request=async(method:string)=>{
      if(method==='thread/start')return {thread:{id:'fixture'}}
      assert.equal(method,'turn/start')
      const draft={type:'agentMessage',id:'first',phase:'commentary',text:'working'}
      const answer={type:'agentMessage',id:'last',phase:'final_answer',text:'finished'}
      notify('item/agentMessage/delta',{itemId:draft.id,delta:draft.text})
      notify('item/completed',{item:draft})
      notify('item/started',{item:{type:'imageGeneration',id:'img'}})
      if(via==='item')notify('item/completed',{item:answer})
      if(via==='image-only')notify('item/completed',{item:{type:'imageGeneration',id:'img',status:'failed'}})
      const items=via==='failed-with-explanation'?[{type:'imageGeneration',id:'img',status:'canceled'},answer]:
        via==='turn'?[draft,answer]:[]
      notify('turn/completed',{turn:{id:'current',status:'completed',items}})
      return {turn:{id:'current'}}
    }
    const target=new CodexChannelTarget({client,name:'fixture',cwd,platform:'whatsapp',externalChatId:'owner',
      bindings:{find(){},put(){}} as any,onEvent:e=>{events.push(e)}})
    try{
      if(via==='image-only'||via==='failed-with-explanation'){
        await assert.rejects(target.deliver(source),{delivery:'incomplete'})
        assert.equal(events.some(e=>e.type==='final'),false)
        assert.equal(events.at(-1).status,'incomplete')
        assert.match(events.at(-1).notice,/图片生成/)
        if(via==='failed-with-explanation')assert.match(events.at(-1).notice,/finished/)
        assert.doesNotMatch(events.at(-1).notice,/working/)
        assert.equal(events.filter(e=>e.type==='turn-completed').length,1)
      }else{
        await target.deliver(source)
        assert.equal(events.find(e=>e.type==='final')?.text,'finished')
      }
      assert.equal(events.filter(e=>e.type==='turn-started').length,1)
      assert.ok(events.findIndex(e=>e.type==='turn-started')<events.findIndex(e=>e.type==='progress'))
    }finally{target.shutdown()}
  })
}

test('read-only MCP reconnect precedes first file turn only; progress and empty finals cannot count as replies',async t=>{
  const cwd=mkdtempSync(join(realpathSync(tmpdir()),'empty-final-'))
  const client:any=new EventEmitter(), events:any[]=[], calls:string[]=[]
  const draft={type:'agentMessage',id:'first',phase:'commentary',text:'working'}
  client.running=true
  let order=0
  client.request=async(method:string,params:any)=>{
    calls.push(method)
    if(method==='thread/start')return {thread:{id:'fixture'}}
    if(method==='mcpServer/tool/call'){
      calls.push([params.threadId,params.server,params.tool,Object.keys(params.arguments).length].join(':'))
      throw Error('older server')
    }
    assert.equal(method,'turn/start')
    const id=String(++order)
    const items:any[]=[draft]
    if(order===2)items.push({type:'agentMessage',id:'empty',phase:'final_answer',text:'  '})
    if(order===3)items.push({type:'agentMessage',id:'ok',phase:'final_answer',text:'answer'})
    client.emit('notification',{method:'turn/completed',params:{threadId:'fixture',turnId:id,turn:{id,status:'completed',items}}})
    return {turn:{id}}
  }
  const target=new CodexChannelTarget({client,name:'fixture',cwd,platform:'whatsapp',externalChatId:'owner',
    supportsOriginals:true,bindings:{find(){},put(){}} as any,onEvent:e=>{events.push(e)}})
  t.after(()=>{target.shutdown();rmSync(cwd,{recursive:true,force:true})})
  for(let i=0;i<2;i++){
    await assert.rejects(target.deliver(source),{delivery:'incomplete'})
    assert.equal(events.at(-1).status,'incomplete')
    assert.match(events.at(-1).notice,/未收到/)
    assert.equal(target.activeFiles,undefined)
  }
  await target.deliver(source)
  assert.deepEqual(events.filter(e=>e.type==='final').map(e=>e.text),['answer'])
  assert.deepEqual(calls,['thread/start','mcpServer/tool/call','fixture:whatsapp-channel:list_channels:0',
    'turn/start','turn/start','turn/start'])
})

for (const [scenario,files,rejected] of [
  ['revoked',0,2],['revoked-pathless',0,1],['text-only',0,1],['sparse',1,0],
  ['many-failed',1,0],['same-id',1,0],['missing',1,1],
] as const) {
  test('generated image lifecycle: '+scenario,async t=>{
    const cwd=mkdtempSync(join(realpathSync(tmpdir()),'outbound-images-'))
    const previous=process.env.CODEX_HOME
    process.env.CODEX_HOME=cwd
    t.after(()=>{
      if(previous===undefined)delete process.env.CODEX_HOME
      else process.env.CODEX_HOME=previous
      rmSync(cwd,{recursive:true,force:true})
    })
    const dir=join(cwd,'generated_images','fixture')
    mkdirSync(dir,{recursive:true})
    const img={type:'imageGeneration',id:'first',status:'completed',savedPath:join(dir,'synthetic.png')}
    writeFileSync(img.savedPath,'synthetic',{mode:0o600})
    const client:any=new EventEmitter(),events:any[]=[]
    client.running=true
    let offered=false
    const notify=(method:string,rest:object)=>client.emit('notification',{method,params:{threadId:'fixture',turnId:'current',...rest}})
    client.request=async(method:string,params:any)=>{
      if(method==='thread/start')return {thread:{id:'fixture'}}
      assert.equal(method,'turn/start')
      offered=JSON.stringify(params.input).includes('Channel reply_ref=')
      const failed={type:img.type,id:img.id,status:'failed'}
      if(scenario==='many-failed')for(let i=0;i<8;i++){
        notify('item/completed',{item:{...failed,id:'attempt-'+i}})
      }
      if(scenario==='same-id')notify('item/completed',{item:failed})
      notify('item/completed',{item:img})
      const items=scenario==='revoked'?[{...img,status:'failed'},{...img,id:'second',status:'cancelled'}]:
        scenario==='revoked-pathless'?[failed]:
        [{type:img.type,id:img.id,status:'completed'}]
      if(scenario==='missing')items.push({type:img.type,id:'second',status:'completed'})
      notify('turn/completed',{turn:{id:'current',status:'completed',items}})
      return {turn:{id:'current'}}
    }
    const target=new CodexChannelTarget({client,name:'fixture',cwd,platform:'whatsapp',externalChatId:'owner',
      supportsOriginals:scenario!=='text-only',bindings:{find(){},put(){}} as any,onEvent:e=>{events.push(e)}})
    try{
      await target.deliver(source)
      assert.equal(offered,scenario!=='text-only')
      const result=events.find(e=>e.type==='final').originals
      assert.equal(result.files.length,files)
      assert.equal(result.rejected,rejected)
    }finally{target.shutdown()}
  })
}

test('snapshots drain before seal; old references cannot stage in a later turn',async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'stage-races-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const a=new TurnFiles(source,cwd),b=new TurnFiles(source,cwd)
  for(const file of ['a','b','c'])writeFileSync(join(cwd,file),file,{mode:0o600})
  await a.stage('current',['a'],a.ref)
  const tasks=['b','c'].map(name=>a.stage('current',[name],a.ref))
  const [batch,results]=await Promise.all([a.finish('fixture'),Promise.allSettled(tasks)])
  assert.equal(results.every(v=>v.status==='fulfilled'),true)
  assert.equal(batch.files.length,3)
  await assert.rejects(b.stage('current',['a'],a.ref))
  await assert.rejects(b.stage('current',['a'],''))
  await assert.rejects(a.stage('current',['a'],a.ref))
})
test('duplicate 15 MiB image counts once, even over remaining quota',async()=>{
  const box=new TurnFiles(source,process.cwd())
  const raw=Buffer.alloc(15*1024*1024)
  Buffer.from('89504e470d0a1a0a','hex').copy(raw)
  const data=raw.toString('base64')
  for(let i=0;i<2;i++)box.inline('image/png',data)
  const result=await box.finish('fixture')
  assert.equal(result.files.length,1)
  assert.equal(result.rejected,0)
})
for(const status of ['completed','interrupted','failed']){
  test('bind early notifications only to the accepted turn: '+status,async t=>{
    const cwd=mkdtempSync(join(tmpdir(),'early-notice-'))
    t.after(()=>rmSync(cwd,{recursive:true,force:true}))
    const client:any=new EventEmitter(),finals:string[]=[]
    const manager=new CodexRuntimeManager({name:'whatsapp',resolveReplyTarget:(s:string)=>s,
      startStream:async()=>({}),finishStream:async (_:unknown,text:string)=>{finals.push(text);return null}
    } as any,{platform:'whatsapp',externalChatId:'owner',bindingsPath:join(cwd,'bindings.json')})
    client.running=true
    const notify=(method:string,rest:object)=>client.emit('notification',{method,params:{threadId:'fixture',...rest}})
    client.request=async(method:string)=>{
      if(method==='thread/start')return {thread:{id:'fixture'}}
      if(method!=='turn/start')throw Error('unexpected')
      if(status==='completed')notify('turn/completed',{turn:{id:'previous',status,items:[{type:'agentMessage',text:'previous-only'}]}})
      notify('turn/started',{turn:{id:'active'}})
      notify('item/agentMessage/delta',{turnId:'active',itemId:'x',delta:'current-draft'})
      notify('turn/completed',{turn:{id:'active',status,items:[]}})
      return {turn:{id:'active'}}
    }
    const target=new CodexChannelTarget({client,name:'fixture',cwd,platform:'whatsapp',externalChatId:'owner',
      bindings:{find(){},put(){}} as any,onEvent:(e,s)=>(manager as any).onEvent('fixture',e,'owner',s.meta)})
    const before=[counters.replies,counters.repliesFailed]
    try{
      await target.deliver(source)
      assert.equal(finals.length,1)
      assert.doesNotMatch(finals[0],/previous-only/)
      if(status==='completed')assert.match(finals[0],/current-draft/)
      else assert.match(finals[0],new RegExp(status))
      assert.deepEqual([counters.replies-before[0],counters.repliesFailed-before[1]],status==='completed'?[1,0]:[0,1])
    }finally{target.shutdown();await manager.stop()}
  })
}
