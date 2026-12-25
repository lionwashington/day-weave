import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {RuntimeTargetMessage} from '../../channels/core/src/targets.ts'

test('Copyparty originals survive a durable session handoff without republishing or trusting metadata',async t=>{
  const home=mkdtempSync(join(realpathSync(tmpdir()),'inbox-switch-'))
  const env={...process.env}
  t.after(()=>{ process.env=env;rmSync(home,{recursive:true,force:true}) })
  const root=join(home,'state','copyparty-inbox')
  Object.assign(process.env,{KA_HOME:home,KA_CONFIG_DIR:join(home,'config'),KA_STATE_DIR:join(home,'state'),KA_NATIVE_PYTHON:'python3'})
  for(const dir of ['config','shared/ops','state/copyparty-inbox/private/spool'])mkdirSync(join(home,dir),{recursive:true,mode:0o700})
  writeFileSync(join(home,'config','copyparty-inbox.json'),'{}')
  writeFileSync(join(home,'shared','ops','copyparty-inbox.py'),`
import json,sys,os,shutil
from pathlib import Path
root=Path(os.environ['KA_STATE_DIR'])/'copyparty-inbox'
items=json.load(sys.stdin)
if sys.argv[1]=='put':
    dest=root/('view' if sys.platform=='darwin' else 'private/mount')/sys.argv[2]
    dest.mkdir(parents=True)
    for path in items: shutil.copyfile(path,dest/Path(path).name)
elif sys.argv[1]=='health':
    assert items==['alpha']
    down=(root/'offline').exists()
    print(json.dumps(dict(ready=not down,server=True,mount=True,reserve_ok=True,unavailable=items if down else [])))
else: raise ValueError()
`)
  const {downloadOriginal,publish,releaseDownloads,previewPath,projected}=await import('../../channels/core/src/copyparty.ts')
  const {SwitchBuffer}=await import('../../channels/core/src/codex/switch-buffer.ts')
  const {buildCodexTurnInput}=await import('../../channels/core/src/codex/channel-target.ts')
  const {AntigravityTarget}=await import('../../channels/core/src/antigravity-target.ts')
  const original=Buffer.from('89504e470d0a1a0a00000000','hex')
  const path=await downloadOriginal('',async dir=>{
    const file=join(dir,'一 张图.png')
    writeFileSync(file,original)
    return file
  })
  const staged=[{path,kind:'image'}]
  const files=await publish('alpha',staged)
  await releaseDownloads(staged)
  const meta={channel_name:'alpha',chat_id:'synthetic',attachment_path:files[0].path,attachment_count:'1',
    attachment_1_path:files[0].path,attachment_1_kind:'image'}
  const file=join(home,'queue.json')
  const queue=new SwitchBuffer('alpha',file)
  await queue.deliver({content:'original',meta,attachments:files})
  const saved=readFileSync(file,'utf8')
  assert.doesNotMatch(saved,/private\/mount|private\/spool/)
  const seen:RuntimeTargetMessage[]=[]
  const target={name:'alpha',runtime:'codex',deliver:async (m:RuntimeTargetMessage)=>{seen.push(m)}}
  await new SwitchBuffer('alpha',file).drain(target)
  assert.equal(seen.length,1)
  const message=seen[0]
  assert.ok(projected(message.attachments!))
  assert.deepEqual(readFileSync(previewPath(message.attachments![0])!),original)
  assert.ok((buildCodexTurnInput(message,'lark')[0] as any).text.includes(files[0].path))
  const inputs=await AntigravityTarget.prototype.inputs.call({originals:false} as any,message)
  assert.ok(inputs.content.includes(files[0].path))
  assert.equal(inputs.images[0].data,original.toString('base64'))
  assert.doesNotMatch(inputs.content,/private\/mount/)
  assert.equal(projected(JSON.parse(JSON.stringify(files))),false)
  const {TurnFiles}=await import('../../channels/core/src/outbound.ts')
  const cwd=join(home,'work')
  mkdirSync(cwd)
  const reply=new TurnFiles(message,cwd)
  await reply.stage('current',[files[0].path],reply.ref)
  const returned=await reply.finish('fixture')
  assert.equal(returned.rejected,0)
  assert.deepEqual(returned.files[0].bytes,original)
  const load=async (change:(entry:any)=>void)=>{
    const journal=JSON.parse(saved)
    change(journal.entries[0])
    writeFileSync(file,JSON.stringify(journal))
    const restored=new SwitchBuffer('alpha',file)
    await restored.deliver({content:'next',meta:{}})
    const notices:string[]=[]
    seen.length=0
    await restored.drain(target,()=>true,()=>{},async chat=>{notices.push(chat)})
    return {notices,results:seen.map(x=>x.content),status:restored.state.entries[0].status}
  }
  assert.deepEqual(await load(e=>{delete e.inboxMate}),{notices:[],results:['original','next'],status:'delivered'})
  for(const change of [
    (e:any)=>{e.inboxMate='other'},
    (e:any)=>{e.message.meta.channel_name='other'},
    (e:any)=>{e.message.attachments[0].path=join(home,'other.png')},
    (e:any)=>{e.message.attachments[0].path+='/../other.png'},
  ]){
    const {results,status}=await load(change)
    assert.deepEqual(results,['next'])
    assert.equal(status,'unavailable')
  }
  await assert.rejects(queue.deliver({content:'forged',meta,attachments:structuredClone(files)}),/unverified/)
  await assert.rejects(queue.drain({...target,name:'other'}),/owner/)
  writeFileSync(join(root,'offline'),'')
  const expired={notices:['synthetic'],results:['next'],status:'unavailable'}
  assert.deepEqual(await load(()=>{}),expired)
  rmSync(join(root,'offline'))
  rmSync(previewPath(files[0])!)
  assert.deepEqual(await load(()=>{}),expired)
})
