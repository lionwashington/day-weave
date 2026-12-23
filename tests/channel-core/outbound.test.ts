import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, symlinkSync, linkSync, rmSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TurnFiles, ownerTurn, sendOriginals } from '../../channels/core/src/outbound.ts'
import { WhatsAppProgress } from '../../channels/whatsapp/progress.ts'
import { CodexRuntimeManager } from '../../channels/core/src/codex/runtime-manager.ts'

test('one pending preview per request; equal peer-local IDs finish independently in reverse order', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'reply-routing-'))
  const starts: string[] = [], finals: string[] = []
  const manager = new CodexRuntimeManager({
    name: 'whatsapp', resolveReplyTarget: (id: string) => id,
    startStream: async (_: string, text: string) => starts.push(text),
    finishStream: async (id: number, text: string) => { finals.push(id + ':' + text); return null },
    sendOriginal: async () => 'rejected',
  } as any, { platform: 'whatsapp', bindingsPath: join(cwd,'bindings.json'), externalChatId: 'owner' })
  t.after(async () => { await manager.stop(); rmSync(cwd,{recursive:true,force:true}) })
  const emit = (manager as any).onEvent.bind(manager)
  for (const name of ['first','second']) {
    const meta = { chat_id: 'owner', message_id: name }
    await emit(name, {type:'pending',queued:name==='second'}, 'owner', meta)
    await emit(name, {type:'turn-started',turnId:'shared'}, 'owner', meta)
  }
  assert.equal(starts.length, 2)
  assert.match(starts[1], /已排队/)
  await assert.rejects(emit('second', {type:'final',turnId:'shared',text:'two',
    originals:{files:[{name:'sample.txt',bytes:Buffer.from('ok')}],rejected:0}},'owner'), {delivery:'incomplete'})
  await emit('first', {type:'final',turnId:'shared',text:'one'},'owner')
  assert.match(finals[0], /^2:.*-second\].*two.*未发送 1/s)
  assert.match(finals[1], /^1:.*-first\].*one$/s)
  assert.equal((manager as any).streams.size, 0)
})

const source = {content:'x',meta:{chat_id:'owner', message_id:'one'}}
test('owner gate: no forwards, cron or unverified chat', () => {
  assert.ok(ownerTurn('whatsapp',source))
  assert.ok(!ownerTurn('lark',source))
  assert.ok(!ownerTurn('telegram',source))
  for (const tag of ['cc','cron']) assert.ok(!ownerTurn('whatsapp',{...source,meta:{...source.meta,source:tag}}))
})

test('atomic, bounded, sender-scoped snapshots with no path escapes', async t=>{
  const cwd=mkdtempSync(join(realpathSync(tmpdir()),'outbound-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const put=(name:string)=>writeFileSync(join(cwd,name),'hello',{mode:0o600})
  for (const name of ['.env','id_ed25519','secrets.yaml','demo.pdf','draft','huge']) put(name)
  truncateSync(join(cwd,'huge'),29*1024*1024)
  symlinkSync('demo.pdf',join(cwd,'link'))
  symlinkSync('.',join(cwd,'dir'))
  linkSync(join(cwd,'draft'),join(cwd,'alias'))
  const box=new TurnFiles(source,cwd)
  for (const name of ['.env','id_ed25519','secrets.yaml','../draft','alias','dir/demo.pdf','link','huge',
    join(cwd,'.env'),join(cwd,'link'),cwd+'/draft/../demo.pdf',cwd+'-other/demo.pdf'])
    await assert.rejects(box.stage('owner',['demo.pdf',name],box.ref))
  await assert.rejects(box.stage('elsewhere',['demo.pdf'],box.ref))
  assert.equal((await box.finish('fixture')).files.length,0)
  await assert.rejects(box.stage('current',['demo.pdf'],box.ref))
  const copy=new TurnFiles(source,cwd)
  assert.equal(await copy.stage('current',['demo.pdf',join(cwd,'demo.pdf')],copy.ref),1)
  const batch=await copy.finish('fixture',[join(cwd,'demo.pdf')])
  assert.equal(batch.rejected,1)
  assert.equal(batch.files.length,1)
  const receipt=await sendOriginals({sendOriginal:async()=>{throw Error('uncertain')}} as any,'owner',batch)
  assert.deepEqual(receipt,{accepted:0,unknown:1,rejected:1})
})

test('resend an explicit image only from the bound Codex thread, not a sibling or a symlink',async t=>{
  const cwd=mkdtempSync(join(realpathSync(tmpdir()),'history-'))
  const previous=process.env.CODEX_HOME
  process.env.CODEX_HOME=cwd
  t.after(()=>{
    if(previous===undefined)delete process.env.CODEX_HOME
    else process.env.CODEX_HOME=previous
    rmSync(cwd,{recursive:true,force:true})
  })
  const root=join(cwd,'generated_images')
  const png=Buffer.from('89504e470d0a1a0a00','hex')
  for(const thread of ['current','other']){
    mkdirSync(join(root,thread),{recursive:true})
    writeFileSync(join(root,thread,'test.png'),png,{mode:0o600})
  }
  const good=join(root,'current','test.png')
  const other=join(root,'other','test.png')
  writeFileSync(join(root,'current','bad.png'),'not an image',{mode:0o600})
  symlinkSync(other,join(root,'current','link.png'))
  const plain=new TurnFiles(source,cwd)
  await assert.rejects(plain.stage('current',[good],plain.ref))
  assert.equal((await plain.finish('current')).rejected,1)
  const turn=new TurnFiles(source,cwd,'current')
  for(const path of [other,'generated_images/other/test.png',root+'/other/../current/test.png',
    join(root,'current','link.png'),join(root,'current','bad.png')])
    await assert.rejects(turn.stage('current',[path],turn.ref))
  assert.equal(await turn.stage('current',[good],turn.ref),1)
  assert.deepEqual(await turn.finish('current',[good]),{files:[{name:'test.png',bytes:png}],rejected:0})
})

test('WhatsApp preview failure cannot consume a final, uncertain final edits cannot double send',async()=>{
  let fresh=0
  const fallback=async()=>{fresh++;return null}
  const progress=new WhatsAppProgress('…',async()=>false)
  await progress.update('partial')
  await progress.finish('final',fallback)
  assert.equal(fresh,1)
  const uncertain=new WhatsAppProgress('…',async()=>{throw Error()})
  assert.match((await uncertain.finish('final',fallback))!,/not confirmed/)
  assert.equal(fresh,1)
})

test('file quota spans tool calls; a failing batch cannot invalidate earlier staged bytes', async t => {
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'file-quota-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const names=Array.from({length:6},(_,i)=>'fixture-'+i+'.pdf')
  for(const name of names)writeFileSync(join(dir,name),name,{mode:0o600})
  const turn=new TurnFiles(source,dir)
  assert.equal(await turn.stage('current',names.slice(0,4),turn.ref),4)
  await assert.rejects(turn.stage('current',names.slice(4),turn.ref))
  assert.equal(await turn.stage('current',[names[5]],turn.ref),5)
  const batch=await turn.finish('unused')
  assert.deepEqual(batch.files.map(f=>f.name),[...names.slice(0,4),names[5]])
  assert.deepEqual(await sendOriginals({} as any,'owner',batch),{accepted:0,unknown:0,rejected:5})
})

test('WhatsApp keeps a long turn visible, but does not depend on editing an expired preview',async t=>{
  t.mock.timers.enable({apis:['Date','setInterval'],now:10000})
  const edits:string[]=[]
  const progress=new WhatsAppProgress('pending',async text=>{edits.push(text);return true},new AbortController().signal)
  t.mock.timers.tick(30_000)
  await Promise.resolve()
  assert.match(edits[0],/pending.*30s/)
  t.mock.timers.tick(720_000)
  await Promise.resolve()
  let sent=0
  assert.equal(await progress.finish('final',async()=>{sent++;return null}),null)
  assert.equal(sent,1)
  assert.ok(!edits.includes('final'))
})
