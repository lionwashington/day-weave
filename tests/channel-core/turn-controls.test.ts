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
  assert.match(listing,/first.*\d+ 秒/)
  assert.match(listing,/1\. remove · 等待/)
  assert.doesNotMatch(listing,/keep|cron|cc/)
  assert.doesNotMatch(command('/queue','b'),/first|remove/)
  assert.match(command('/queue 1','b'),/keep/)
  assert.doesNotMatch(command('/queue 1'),/keep/)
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
  assert.match(command('/queue'),/2\. correction.*\n1\. next/)
  const tail=send('tail')
  assert.match(command('/queue'),/2\. correction.*\n1\. next.*\n3\. tail/)
  assert.match(command('/interrupt duplicate'),/未重复/)
  await tick()
  assert.deepEqual(trace,['old'])
  gate.resolve()
  await Promise.all([first,next,tail])
  assert.deepEqual(trace,['old','cancel:old','correction','next','tail'])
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
  assert.match(listing,/private/)
  assert.doesNotMatch(listing,/hidden-name/)
  assert.match(q.control({kind:'clear'},clear,'lark'),/移除 1 条/)
  await assert.rejects(next,/preview failed/)
  gate.resolve()
  await first
  assert.equal(q.busy,false)
})

test('numbered controls are strict; typos cannot become a bulk clear or a model prompt',()=>{
  assert.deepEqual(parseTurnCommand(' /QUEUE  2 '),{kind:'queue',id:2})
  assert.deepEqual(parseTurnCommand('/clear 2'),{kind:'clear',id:2})
  assert.equal(parseTurnCommand('/cancel 2'),undefined)
  for (const cmd of ['/stop 2','/stopall 2','/queue 0','/clear -1','/clear 01','/clear 2.0','/clear 2 3',
    '/clear 2\n/stop','/queue 9007199254740992','/clear all']) {
    assert.equal(parseTurnCommand(cmd)?.kind,'invalid',cmd)
  }
})

test('waiters retain their IDs across promotion and gaps; an empty queue starts over',async()=>{
  const gates=[Promise.withResolvers<void>(),Promise.withResolvers<void>()]
  const started:string[]=[], withdrawn:string[]=[]
  const q=new TurnQueue(async (s,c)=>{
    const index=started.push(s.content)-1
    await gates[index]?.promise
    assert.ok(!c.signal.aborted)
  },(event,s)=>{if(event.type==='withdrawn')withdrawn.push(s.content)})
  const add=(s:string)=>q.add(msg(s),'lark')
  const cmd=(s:string)=>q.control(parseTurnCommand(s)!,msg(s),'lark')
  const jobs=['active','one','two','three'].map(add)
  assert.match(cmd('/queue'),/1\. one.*\n2\. two.*\n3\. three/)
  for(const c of ['/clear 0','/stop 2','/stopall 1'])assert.match(cmd(c),/未执行/)
  gates[0].resolve()
  await jobs[0]
  for (const op of ['/queue','/clear']) assert.match(cmd(op+' 1'),/找不到序号为 1 的等待消息/)
  assert.match(cmd('/queue 2'),/two/)
  assert.match(cmd('/clear 2'),/已移除.*2/)
  await jobs[2]
  assert.match(cmd('/clear 2'),/找不到序号为 2 的等待消息/)
  jobs.push(add('four'))
  assert.match(cmd('/queue'),/3\. three.*\n4\. four/)
  gates[1].resolve()
  await Promise.all(jobs)
  assert.deepEqual(started,['active','one','three','four'])
  assert.deepEqual(withdrawn,['two'])
  const again=[add('after'),add('fresh')]
  assert.match(cmd('/queue'),/1\. fresh/)
  assert.match(cmd('/clear 2'),/找不到/)
  await Promise.all(again)
})

test('reuse only the free tail of this chat, including a cleared queue behind an active turn',async()=>{
  const gate=Promise.withResolvers<void>()
  const ran:string[]=[]
  const q=new TurnQueue(async (s,c)=>{
    ran.push(s.content)
    await gate.promise
    assert.ok(!c.signal.aborted)
  },()=>{})
  const add=(s:string,chat='a')=>q.add(msg(s,chat),'lark')
  const cmd=(s:string,chat='a')=>q.control(parseTurnCommand(s)!,msg(s,chat),'lark')
  const jobs=['active','one','two','three'].map(s=>add(s))
  cmd('/clear 2')
  jobs.push(add('four'))
  assert.match(cmd('/queue'),/1\. one.*\n3\. three.*\n4\. four/)
  cmd('/clear 4')
  assert.match(cmd('/queue 4'),/找不到/)
  jobs.push(add('replacement'))
  assert.match(cmd('/queue 4'),/\nreplacement$/)
  cmd('/clear 4')
  cmd('/clear 3')
  jobs.push(add('new-two'))
  assert.match(cmd('/queue'),/1\. one.*\n2\. new-two/)
  jobs.push(add('other','b'),add('other-next','b'))
  cmd('/clear')
  jobs.push(add('new-one'))
  assert.match(cmd('/queue 1'),/\nnew-one$/)
  assert.match(cmd('/queue 2','b'),/\nother-next$/)
  gate.resolve()
  await Promise.all(jobs)
  assert.deepEqual(ran,['active','other','other-next','new-one'])
})

test('previews count 100 visible characters; details preserve lines, never attachment paths',async()=>{
  const gate=Promise.withResolvers<void>()
  const q=new TurnQueue(()=>gate.promise,()=>{})
  const prefix='字'.repeat(99)+'👩‍💻'
  const original=prefix+'\nlast'
  const caption={...msg(original),attachments:[{kind:'file',path:'secret-path'}]}
  const generated = {meta:{...caption.meta,attachment_placeholder:'true'},content:'[attachment: secret-name.pdf]'}
  const jobs=[msg('running'),msg(prefix),caption,{...caption,...generated},generated,{...caption,content:'[image]'}]
    .map(s=>q.add(s,'lark'))
  const cmd=(s:string)=>q.control(parseTurnCommand(s)!,msg(s),'lark')
  const list=cmd('/queue')
  assert.ok(list.includes('1. '+prefix+' · 等待'))
  assert.ok(list.includes('2. '+prefix+'......'))
  assert.doesNotMatch(list,/secret|last/)
  assert.ok(cmd('/queue 2').endsWith(original))
  assert.doesNotMatch(cmd('/queue 2')+cmd('/queue 3')+cmd('/queue 4'),/secret/)
  assert.match(cmd('/queue 4'),/附件下载失败/)
  assert.match(cmd('/queue 5'),/\[image\]/)
  gate.resolve()
  await Promise.all(jobs)
})

test('duplicate texts, chat-local IDs and a failed withdrawal keep distinct delivery promises',async()=>{
  const gate=Promise.withResolvers<void>()
  const ran:string[]=[], removed:string[]=[]
  const q=new TurnQueue(async s=>{ran.push(s.meta.message_id);await gate.promise},(e,s)=>{
    if(e.type!=='withdrawn')return
    removed.push(s.meta.message_id)
    if(s.meta.message_id==='a2')throw Error('notice unavailable')
  })
  const jobs=[q.add(msg('active'),'lark')]
  const cmd=(s:string,chat='a')=>q.control(parseTurnCommand(s)!,msg(s,chat),'lark')
  for(let i=1;i<=12;i++){
    for(const chat of ['a','b']){
      const s=msg('duplicate',chat)
      s.meta.message_id=chat+i
      jobs.push(q.add(s,'lark'))
    }
  }
  assert.match(cmd('/queue'),/12\. duplicate/)
  const failed=assert.rejects(jobs[3],/notice unavailable/)
  assert.match(cmd('/clear 2'),/已移除序号为 2/)
  await failed
  assert.match(cmd('/queue 2','b'),/duplicate/)
  assert.match(cmd('/clear'),/已移除 11 条/)
  assert.match(cmd('/queue','b'),/等待 12 条/)
  assert.equal(removed[0],'a2')
  gate.resolve()
  await Promise.allSettled(jobs)
  assert.equal(removed.length,12)
  assert.deepEqual(ran,['active',...Array.from({length:12},(_,i)=>'b'+(i+1))])
})
