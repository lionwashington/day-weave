import assert from 'node:assert/strict'
import test from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {dispatchTargets,deliverToTarget} from '../../channels/core/src/dispatch.ts'
import type {Platform} from '../../channels/core/src/platform.ts'
import {registerRuntimeTarget,unregisterRuntimeTarget} from '../../channels/core/src/targets.ts'
import {TurnQueue,parseTurnCommand} from '../../channels/core/src/turn-queue.ts'

const msg=(content:string,chat_id='a')=>({content,meta:{lark_verified_owner:'true',chat_id,message_id:content}})
test('only single authorized owner ingress controls a mate; delegated text is not a capability',async t=>{
  const calls:string[]=[], inputs:string[]=[], replies:string[]=[]
  const p={name:'lark',send:async (_:string,s:string)=>{replies.push(s);return null}} as Platform
  for(const name of ['left','right']){
    registerRuntimeTarget({name,runtime:'codex',deliver:async m=>{inputs.push(m.content)},
      controlTurn(c){calls.push(name+':'+c.kind);return 'done'}})
    t.after(()=>unregisterRuntimeTarget(name))
  }
  const m=msg('/stop').meta
  await dispatchTargets(p,['left','right'],'/stopall',m)
  await dispatchTargets(p,['all'],'/clear',m)
  await dispatchTargets(p,['left'],'/interrupt change',m,[{path:'never-read',kind:'file'}])
  for(const denied of [{lark_verified_owner:'false'},{message_id:''},{source:'cron'},{source:'cc'}]){
    await dispatchTargets(p,['left'],'/stop',{...m,...denied})
  }
  assert.deepEqual([calls,inputs],[[],[]])
  assert.equal(replies.length,3)
  await dispatchTargets(p,['left'],'/stop',{...m,literal_text:true})
  await deliverToTarget('left','/stop',{source:'cc'},'left')
  await dispatchTargets(p,['right'],'/QUEUE',m)
  assert.deepEqual(calls,['right:queue'])
  assert.deepEqual(inputs,['/stop','/stop'])
  assert.equal(parseTurnCommand('/stopwatch'),undefined)
  assert.deepEqual(parseTurnCommand('/interrupt  a\n b '),{kind:'interrupt',text:'a\n b'})
})

test('stopall is a per-chat snapshot; never discards another chat, peer, cron or future request',async()=>{
  const started:string[]=[], dropped:string[]=[]
  const block=Promise.withResolvers<void>()
  const q=new TurnQueue(async (s,c)=>{
    started.push(s.content)
    if(s.content==='first'){await block.promise;assert.ok(c.signal.aborted)}
    else assert.ok(!c.signal.aborted)
  },(e,s)=>{if(e.type==='withdrawn')dropped.push(s.content)})
  const send=(m:ReturnType<typeof msg>)=>q.add(m,'lark')
  const jobs=[send(msg('first')),send(msg('remove')),send(msg('keep','b')),
    ...['cron','cc'].map(source=>q.add({content:source,meta:{...msg(source).meta,source}},'lark'))]
  const command=(text:string,chat?:string)=>q.control(parseTurnCommand(text)!,msg(text,chat),'lark')
  assert.match(command('/interrupt invalid','b'),/未中断/)
  const listing=command('/queue')
  assert.match(listing,/等待 1 条/)
  assert.doesNotMatch(listing,/first|remove|keep|cron|cc/)
  assert.match(command('/stopall'),/移除 1 条/)
  assert.match(command('/stop'),/未重复/)
  jobs.push(send(msg('later')))
  assert.deepEqual(started,['first'])
  block.resolve()
  await Promise.all(jobs)
  assert.deepEqual(started,['first','keep','cron','cc','later'])
  assert.deepEqual(dropped,['remove'])
  assert.match(command('/stop'),/没有可中断/)
  assert.match(command('/queue'),/空闲/)
})

test('late native binding, duplicate requests and a rejected previous delivery cannot overtake a correction',async()=>{
  const gate=Promise.withResolvers<void>()
  const trace:string[]=[]
  const q=new TurnQueue(async (s,c)=>{
    trace.push(s.content)
    if(s.content==='old')await gate.promise
    c.onStop(()=>trace.push('cancel:'+s.content))
    if(s.content==='old')throw Error('cancelled')
  },()=>{})
  const send=(text:string)=>q.add(msg(text),'lark')
  const command=(text:string)=>q.control(parseTurnCommand(text)!,msg(text),'lark')
  const first=assert.rejects(send('old')), next=send('next')
  assert.match(command('/interrupt'),/请使用/)
  assert.match(command('/interrupt correction'),/优先/)
  assert.match(command('/interrupt duplicate'),/未重复/)
  await tick()
  assert.deepEqual(trace,['old'])
  gate.resolve()
  await Promise.all([first,next])
  assert.deepEqual(trace,['old','cancel:old','correction','next'])
  assert.equal(q.busy,false)
})

test('failed or missing owner proof, attachment titles and preview failures cannot stop the wrong turn',async()=>{
  const gate=Promise.withResolvers<void>()
  const q=new TurnQueue(async(_,control)=>{
    await gate.promise
    assert.ok(!control.signal.aborted)
  },async e=>{if(e.type==='withdrawn')throw Error('preview failed')})
  const first=q.add(msg('first'),'lark')
  const next=q.add({...msg('private'),attachments:[{kind:'image',path:'hidden-name'}]},'lark')
  const clear=msg('/clear')
  assert.match(q.control({kind:'stopall'},{...clear,meta:{}},'lark'),/未获授权/)
  const listing=q.control({kind:'queue'},clear,'lark')
  assert.match(listing,/1 个附件/)
  assert.doesNotMatch(listing,/hidden-name|private/)
  assert.match(q.control({kind:'clear'},clear,'lark'),/移除 1 条/)
  await assert.rejects(next,/preview failed/)
  gate.resolve()
  await first
  assert.equal(q.busy,false)
})
