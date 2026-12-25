import './fixtures/isolated-channel.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SwitchBuffer } from '../../channels/core/src/codex/switch-buffer.ts'
test('journal write errors cannot resurrect a rejected message or release an uncommitted hold',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'switch-writes-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const buffer=new SwitchBuffer('mate',join(dir,'mate.json'))
  const save=buffer.save.bind(buffer)
  buffer.save=()=>{throw Error('disk full')}
  await assert.rejects(buffer.deliver({content:'rejected',meta:{}}),/disk full/)
  buffer.save=save
  await buffer.deliver({content:'accepted',meta:{}})
  const seen:string[]=[]
  const target={name:'mate',runtime:'codex',deliver:async(m:any)=>{seen.push(m.content)}}
  buffer.save=()=>{throw Error('disk full')}
  await assert.rejects(buffer.drain(target),/disk full/)
  assert.equal(buffer.state.entries[0].status,'pending')
  buffer.save=()=>{if(!buffer.state.held)throw Error('disk full');save()}
  await assert.rejects(buffer.drain(target),/disk full/)
  assert.equal(buffer.state.held,true)
  buffer.save=save
  await buffer.drain(target)
  assert.deepEqual(seen,['accepted'])
})
test('a restarted drain marks in-flight uncertain, retains pending on ownership loss and never replays the uncertain entry',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'switch-fences-'))
  try{
    const f=join(dir,'mate.json'),orig=new SwitchBuffer('mate',f)
    for(const content of ['possibly-sent','pending'])await orig.deliver({content,meta:{}})
    orig.state.entries[0].status='in-flight';orig.save()
    const restarted=new SwitchBuffer('mate',f),seen:string[]=[]
    const target={name:'mate',runtime:'antigravity',deliver:async (m:any)=>{seen.push(m.content)}}
    await assert.rejects(restarted.drain(target,()=>false))
    assert.equal(restarted.state.held,true);assert.equal(restarted.draining,false)
    let switched=false;await restarted.drain(target,()=>true,()=>{switched=true})
    assert.deepEqual(seen,['pending']);assert.equal(switched,true);assert.equal(restarted.state.entries[0].status,'uncertain')
  }finally{rmSync(dir,{recursive:true,force:true})}
})

test('session switch preserves ordered attachments and restores a durable hold without replaying uncertain deliveries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'switch-buffer-'))
  try {
    const file = join(root, 'math.json')
    const buffer = new SwitchBuffer('math', file)
    await buffer.deliver({ content: 'synthetic A', meta: {}, attachments: [{ path: '/synthetic/a.jpg', kind: 'photo' }] })
    await buffer.deliver({ content: 'synthetic B', meta: {} })
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const restored = new SwitchBuffer('math', file)
    const seen: string[] = []
    await restored.drain({ name: 'math', runtime: 'codex', deliver: async message => {
      seen.push(message.content)
      if (message.content.endsWith('A')) { assert.equal(message.attachments?.length, 1); throw new Error('synthetic disconnect') }
    } })
    assert.deepEqual(seen, ['synthetic A', 'synthetic B'])
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries[0].status, 'uncertain')
    await new SwitchBuffer('math', file).drain({ name: 'math', runtime: 'codex', deliver: async () => { assert.fail('must not replay') } })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('messages arriving during drain stay in sequence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'switch-order-'))
  try {
    const buffer = new SwitchBuffer('math', join(root, 'math.json'))
    await buffer.deliver({ content: '1', meta: {} })
    const seen: string[] = []
    await buffer.drain({ name: 'math', runtime: 'codex', deliver: async message => {
      seen.push(message.content)
      if (message.content === '1') await buffer.deliver({ content: '2', meta: {} })
    } })
    assert.deepEqual(seen, ['1', '2'])
    assert.equal(buffer.state.held, false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
