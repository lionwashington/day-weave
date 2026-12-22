import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentApi, decode } from '../agent-api.ts'
// Inbox detection happens at module load. Never let a developer's real
// Copyparty settings turn these offline fixtures into live publications.
process.env.KA_CONFIG_DIR = join(import.meta.dirname,'no-live-config')
const { WhatsApp } = await import('../whatsapp-platform.ts')
const { buildCodexTurnInput } = await import('../../core/src/codex/channel-target.ts')

function fixture(t: any) {
  const dir=mkdtempSync(join(tmpdir(),'wa-fixture-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
const msg=(id:string,body='to study: test')=>({
  // Constructing a mock Response can cross a second before the fixture boots.
  id:'wamid.'+id,from:'user:100',timestamp:String(Math.floor(Date.now()/1000)+10),type:'text',text:{body}
})
const page=(messages:unknown[],next_offset:unknown=2,id='123')=>Response.json({
  object:'whatsapp_agent_platform',entry:[{id,changes:[{field:'messages',
    value:{messaging_product:'whatsapp',messages}}]}],next_offset
})
const ok=()=>Response.json({success:true})
const sent=()=>Response.json({messages:[{id:'wamid.confirmation'}]})

test('creator verification, sticky routing, exact cursor and restart deduplication',async t=>{
  const dir=fixture(t), calls:string[]=[], delivered:any[]=[]
  const first=msg('1')
  const packets=[
    page([first]), page([{...first,timestamp:'1'},first,first],'9007199254740993'),
    new Response(null,{status:204}),
    page([first,msg('2','again'),{...msg('3'),from:'user:101'}],'9007199254740994'),
    page([msg('4')],'9007199254740995','456'),
  ]
  const api=new AgentApi('synthetic',async (url,init)=>{
    assert.equal(init?.redirect,'error')
    calls.push(String(url))
    return String(url).includes('/updates?')?packets.shift()!:ok()
  })
  let p=new WhatsApp(dir,api)
  const dispatch=async (...args:any[])=>{delivered.push(args)}
  assert.equal(p.resolveReplyTarget('owner'),null)
  assert.equal(await p.poll(dispatch,false),false)
  assert.equal(delivered.length,0)
  await p.poll(dispatch,true)
  assert.equal(p.resolveReplyTarget('user:101'),null)
  assert.equal(p.resolveReplyTarget('owner'),'owner')
  p=new WhatsApp(dir,api)
  await p.poll(dispatch,true)
  await p.poll(dispatch,true)
  assert.equal(calls.filter(url=>url.endsWith('offset=9007199254740993')).length,2)
  assert.deepEqual(delivered.map(([r,m])=>[r,m]),[[['study'],'test'],[['study'],'again']])
  assert.doesNotMatch(JSON.stringify([delivered,p.statusFields()]),/user:|synthetic|wamid/)
  assert.equal(statSync(join(dir,'state.json')).mode&0o777,0o600)
  assert.equal(decode('{"next_offset":9007199254740993}').next_offset,'9007199254740993')
  await assert.rejects(p.poll(dispatch,true))
  assert.equal(delivered.length,2)
})

test('no implicit trust on failed verification, malformed pages or broken state',async t=>{
  const dir=fixture(t)
  const packets=[page([msg('1')]),Response.json({error:{code:131005}},{status:403}),
    page([msg('2')],3),Response.json({error:{code:1}},{status:401}),page([],null)]
  const api=new AgentApi('synthetic',async()=>packets.shift()!)
  const p=new WhatsApp(dir,api)
  const reject=async()=>{assert.fail('not verified')}
  await p.poll(reject,true)
  await assert.rejects(p.poll(reject,true))
  await assert.rejects(p.poll(reject,true))
  assert.equal(p.statusFields().paired,false)
  assert.ok(await p.send('owner','no'))
  const file=join(dir,'state.json')
  assert.equal(JSON.parse(readFileSync(file,'utf8')).offset,'2')
  writeFileSync(file,'broken')
  assert.throws(()=>new WhatsApp(dir,api),/refusing/)
})

test('split Unicode on character boundaries and never retry ambiguous failures',async()=>{
  const parts:string[]=[]
  const api=new AgentApi('synthetic',async (_,init)=>{
    const m=JSON.parse(String(init?.body))
    parts.push(m.text.body)
    return parts.length===3?Response.json({error:{code:42,message:'private'}},{status:500}):sent()
  })
  const text='💡'.repeat(4097)
  assert.equal(await api.send('user:100',text),null)
  assert.deepEqual(parts,['💡'.repeat(4096),'💡'])
  assert.match(String(await api.send('user:100','x')),/not confirmed/)
  assert.equal(parts.length,3)
  assert.ok(await new AgentApi('synthetic',async()=>ok()).send('user:100','missing ack'))
})

const data=Buffer.from([37,80,68,70,0,255,20])
const sum=createHash('sha256').update(data).digest()
const media={id:'abc-123',sha256:sum.toString('base64'),filename:'../../unsafe.pdf',caption:'to study: read'}
const meta={id:media.id,sha256:sum.toString('hex'),file_size:data.length,messaging_product:'whatsapp',
  url:'https://lookaside.fbsbx.com/agent/v1/media/abc-123/content'}

test('deliver original bytes and caption together, including Codex path',async t=>{
  const dir=fixture(t)
  const packets=[page([{...msg('pdf'),type:'document',document:media}]),ok(),
    Response.json(meta),new Response(data)]
  const p=new WhatsApp(dir,new AgentApi('synthetic',async()=>packets.shift()!))
  let calls=0
  await p.poll(async (targets,content,meta,attachments)=>{
    assert.deepEqual(targets,['study'])
    assert.equal(content,'read')
    const file=attachments![0].path
    assert.ok(file.startsWith(join(dir,'attachments')+'/'))
    assert.ok(file.endsWith('.pdf'))
    assert.deepEqual(readFileSync(file),data)
    assert.equal(statSync(file).mode&0o777,0o600)
    const input=buildCodexTurnInput({content,meta:{chat_id:String(meta.chat_id)},attachments},'whatsapp')
    assert.ok(JSON.stringify(input).includes(file))
    calls++
  },true)
  assert.equal(calls,1)
})

test('reject redirect targets, oversize, truncation and hash mismatch',async()=>{
  for(const patch of [{url:'https://bad.invalid/content'},{file_size:25e6},{id:'other'}]){
    let n=0
    const api=new AgentApi('synthetic',async()=>{n++;return Response.json({...meta,...patch})})
    await assert.rejects(api.media('document',media))
    assert.equal(n,1)
  }
  for(const body of [data.subarray(1),Buffer.alloc(data.length),Buffer.concat([data,data])]){
    const api=new AgentApi('synthetic',async url=>String(url)===meta.url?new Response(body):Response.json(meta))
    await assert.rejects(api.media('document',media))
  }
  const api=new AgentApi('synthetic',async url=>String(url)===meta.url?new Response(data):Response.json(meta))
  await assert.rejects(api.media('document',{...media,sha256:'wrong'}))
})

test('malformed secrets are never echoed at startup',t=>{
  const root=fixture(t)
  writeFileSync(join(root,'config.yaml'),'channel_kind: whatsapp\n')
  writeFileSync(join(root,'secrets.yaml'),'channels:\n  whatsapp:\n    token: [test-secret-canary\n',{mode:0o600})
  const r=spawnSync(process.execPath,['--experimental-strip-types',join(import.meta.dirname,'../entry.ts')],{
    env:{KA_HOME:root,KA_CONFIG_DIR:root},encoding:'utf8',timeout:5000,
  })
  assert.equal(r.status,1)
  assert.match(r.stderr,/WhatsApp unavailable/)
  assert.doesNotMatch(r.stdout+r.stderr,/test-secret-canary/)
})

test('receipts advance without an inbound turn; broken media is never sent as text',async t=>{
  const dir=fixture(t), packets=[
    page([],1), page([{...msg('doc'),type:'document',document:media}],2),ok(),
    Response.json({...meta,url:'https://bad.invalid/'}),sent(),
  ]
  const calls:string[]=[]
  const p=new WhatsApp(dir,new AgentApi('synthetic',async url=>{
    calls.push(String(url))
    return packets.shift()!
  }))
  const reject=async()=>{assert.fail('should not be delivered')}
  await p.poll(reject,false)
  await p.poll(reject,true)
  assert.match(calls[1],/offset=1$/)
  assert.match(calls[4],/\/messages$/)
  assert.equal(p.statusFields().delivery_failures_total,1)
  assert.equal(JSON.parse(readFileSync(join(dir,'state.json'),'utf8')).offset,'2')
})
