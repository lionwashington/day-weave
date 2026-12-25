// Invoked by copyparty-e2e.py with disposable service accounts and no external APIs.
import assert from 'node:assert/strict'
import {readFileSync,existsSync,readdirSync,statSync} from 'node:fs'
import {join,basename} from 'node:path'
import * as tg from '../../channels/telegram/tests/harness.ts'
import * as lark from '../../channels/lark/tests/harness.ts'

const root=process.env.KA_HOME!
const inboxConfig=readFileSync(join(root,'config/copyparty-inbox.json'),'utf8')
const store=join(root,'state/copyparty-inbox')
const real=(name:string,path:string)=>join(store,'private','data',name,basename(path))
const spool=join(store,'private','spool')
const view=join(store,'view')+'/'
const bytes=Buffer.from('%PDF-1.4\n\x00synthetic\n%%EOF','binary')
function checked(path:string){
  assert(path.startsWith(view))
  assert(!path.includes('private'))
  assert(!path.includes('/attachments/'))
}
const bot=await tg.startMockTelegram()
bot.setDownloadBytes(bytes)
const d=await tg.startDaemon({apiRoot:bot.url,inboxConfig})
const a=await tg.connectClient(d.baseUrl,'alpha')
const b=await tg.connectClient(d.baseUrl,'beta')
const missing=await tg.connectClient(d.baseUrl,'offline')
let id=600
function push(caption:string,file?:string,group?:string){
  const item=++id
  bot.push({update_id:item,message:{message_id:item,date:Math.floor(Date.now()/1000),
    from:{id:12345},chat:{id:12345,type:'private'},
    ...(file?{caption,media_group_id:group,document:{file_id:'pdf'+item,file_unique_id:'file'+item,file_name:file}}:{text:caption})}})
}
try{
  push('to alpha, beta, offline: open','demo.pdf')
  assert(await tg.waitFor(()=>a.received.length===1 && b.received.length===1 && bot.sent().some(v=>v.text.includes('offline：')),16000),JSON.stringify({a:a.received.length,b:b.received.length,missing:missing.received.length,notices:bot.sent().map(msg=>msg.text),spool:readdirSync(spool).length}))
  assert.equal(missing.received.length,0)
  const path=a.received[0].meta.attachment_path
  checked(path)
  assert.equal(path,b.received[0].meta.attachment_path)
  assert.deepEqual(readFileSync(real('alpha',path)),bytes)
  assert.equal(statSync(real('alpha',path)).ino,statSync(real('beta',path)).ino)
  assert(!existsSync(join(d.dataDir,'attachments')))
  push('to alpha: pair','一.pdf','album')
  push('','二.pdf','album')
  assert(await tg.waitFor(()=>a.received.length===2,20000),'album')
  const meta=a.received[1].meta
  assert.equal(meta.attachment_count,'2')
  assert(meta.attachment_1_path.endsWith('一.pdf')&&meta.attachment_2_path.endsWith('二.pdf'))
  assert(!existsSync(real('beta',meta.attachment_1_path)))
  push('to alpha: after')
  assert(await tg.waitFor(()=>a.received.some(x=>x.content==='after')))
  assert.deepEqual(readdirSync(spool),[])
  console.log('Telegram fanout, missing mount, dedup, album order, cleanup, text OK')
}finally{
  await Promise.all([a.close(),b.close(),missing.close()])
  await d.stop();await bot.close()
}

const wh=await lark.startMockWebhook()
const ld=await lark.startDaemon({webhookUrl:wh.url,inboxConfig,inboxRoot:process.env.KA_HOME,pollIntervalSeconds:1,chatId:'oc_test',
  initialState:{last_target_by_chat:{oc_test:'alpha'},last_seen_msg_time:{oc_test:'2028-01-01T00:00:00Z'}}})
const client=await lark.connectClient(ld.baseUrl,'alpha')
try{
  ld.pushMessages('oc_test',[{...lark.ownerMsg({mid:'photo-test',text:'[Image: img_synthetic]',createTime:'2030-01-01 01:01'}),msg_type:'image'}])
  assert(await lark.waitFor(()=>client.received.length>0,20000),'Lark')
  const path=client.received[0].meta.attachment_path
  checked(path)
  assert.equal(readFileSync(real('alpha',path),'utf8'),'fake attachment bytes')
  assert(!existsSync(join(ld.dataDir,'attachments')))
  assert(await lark.waitFor(()=>!readdirSync(spool).length))
  console.log('Lark original and cleanup OK')
}finally{
  await client.close()
  await ld.stop();await wh.close()
}
// Same files, different runtime adapters. The host preview path and writer
// secrets must never be serialized into a model request.
const {downloadOriginal,publish,releaseDownloads}=await import('../../channels/core/src/copyparty.ts')
const {buildCodexTurnInput}=await import('../../channels/core/src/codex/channel-target.ts')
const {AntigravityTarget}=await import('../../channels/core/src/antigravity-target.ts')
const {writeFile,symlink}=await import('node:fs/promises')
const rejected=await downloadOriginal('',async dir=>{
  const p=join(dir,'lie.pdf')
  await symlink(join(root,'config/copyparty-inbox.json'),p)
  return p
})
assert.equal(rejected,'')
await assert.rejects(publish('alpha',[{kind:'file',path:join(root,'config/copyparty-inbox.json')}]))
const png=Buffer.from('89504e470d0a1a0a0001','hex')
const inputs=[]
for(const [kind,name,data] of [['image','photo.png',png],['document','invoice.pdf',bytes]] as const){
  inputs.push({kind,path:await downloadOriginal('',async dir=>{
    const p=join(dir,name)
    await writeFile(p,data)
    return p
  })})
}
const files=await publish('alpha',inputs)
await releaseDownloads(inputs)
const message={content:'check originals',meta:{},attachments:files}
for(const kind of ['telegram','lark'] as const){
  const peer=new AntigravityTarget('alpha','unused','generation',{threadId:'test',cwd:root,model:'test'},'unused',async()=>{},undefined,kind==='telegram')
  const out=await peer.inputs(message)
  assert.deepEqual(out.images,[{type:'image',mimeType:'image/png',data:png.toString('base64')}])
  assert.doesNotMatch(out.content,/synthetic|private|\.telegram-attachments/)
  const codex=buildCodexTurnInput(message,kind)
  for(const f of files){
    checked(f.path)
    assert(out.content.includes(f.path)&&JSON.stringify(codex).includes(f.path))
  }
  assert.equal(codex[1].type,'localImage')
}
assert.deepEqual(readdirSync(spool),[])
console.log('both runtime adapters, images, PDF, symlinks, metadata OK')
