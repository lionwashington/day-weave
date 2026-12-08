import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,join} from 'node:path'
import {AntigravityTarget} from '../../channels/core/src/antigravity-target.ts'
import {pdfExcerpt} from '../../channels/core/src/attachment-pdf.ts'
import {syntheticPdf} from './pdf-fixture.ts'
import {book} from './office-fixture.ts'
test('Telegram originals: one ordered manifest, no extracted bytes, optional image preview and no symlink escapes',async()=>{
  const root=mkdtempSync(join(tmpdir(),'tg-originals-')),dir=join(root,'cache');mkdirSync(dir)
  try{
    const a=new AntigravityTarget('fixture','unused','gen',{cwd:root,threadId:'f',model:'gemini-test'},dir,async()=>{},undefined,true)
    const png=Buffer.from('89504e470d0a1a0a1122','hex'),members=[
      ['scan.pdf','document',syntheticPdf(['DO_NOT_INLINE'])],['photo.png','photo',png],['office.xlsx','document',book()],
      ['movie.mp4','video',Buffer.from([0,255])],['voice.ogg','voice',Buffer.from([0,128])],['unread.bin','file',Buffer.alloc(0)],
      ['animated.tgs','sticker',Buffer.from([31,139])],['music','audio',Buffer.from([3])],
    ] as const
    const attachments=members.map(([name,kind,b])=>{const path=join(dir,name);writeFileSync(path,b);return {path,kind}})
    const result=await a.inputs({content:'one request',meta:{},attachments})
    assert.doesNotMatch(result.content,/DO_NOT_INLINE|extracted text/);assert.deepEqual(result.images,[{type:'image',mimeType:'image/png',data:png.toString('base64')}])
    const manifest=JSON.parse(result.content.split('\n').at(-1)!)
    assert.ok(manifest.every((f:any)=>f.path.startsWith(join(root,'.telegram-attachments/fixture/in-'))))
    assert.deepEqual(manifest.map((f:any)=>({...f,path:basename(f.path)})),members.map(([path,kind,b])=>({path,kind,bytes:b.length})))
    writeFileSync(join(root,'outside'),'private');symlinkSync(join(root,'outside'),join(dir,'link'))
    for(const path of [join(root,'outside'),join(dir,'link'),dir])await assert.rejects(a.inputs({content:'',meta:{attachment_path:path,attachment_kind:'document'}}))
  }finally{rmSync(root,{recursive:true,force:true})}
})
test('ordered, bounded image inputs: do not forward image filenames, unsupported media or symlink escapes',async()=>{
  const root=mkdtempSync(join(tmpdir(),'agy-images-')),files=join(root,'allowed');mkdirSync(files)
  try{
    const a=new AntigravityTarget('fixture','unused','gen',{cwd:root,threadId:'fixture',model:'gemini-test'},files,async()=>{})
    const jpg=Buffer.from('ffd8ff0011','hex'),png=Buffer.from('89504e470d0a1a0a1122','hex')
    writeFileSync(join(files,'b.jpg'),jpg);writeFileSync(join(files,'a.png'),png);writeFileSync(join(root,'outside'),jpg);symlinkSync(join(root,'outside'),join(files,'link'))
    const payload=(items:Array<[string,string]>)=>({content:'caption',meta:{},attachments:items.map(([p,kind])=>({path:join(files,p),kind}))})
    const inputs=await a.inputs(payload([['b.jpg','photo'],['a.png','image']]))
    assert.equal(inputs.content,'caption')
    assert.deepEqual(inputs.images.map(v=>[v.mimeType,v.data]),[['image/jpeg',jpg.toString('base64')],['image/png',png.toString('base64')]])
    assert.ok(!JSON.stringify(inputs).includes('b.jpg'))
    await assert.rejects(a.inputs(payload([['link','photo']])));await assert.rejects(a.inputs(payload([['a.png','audio']])))
    await assert.rejects(a.inputs(payload(Array(11).fill(['b.jpg','photo']))))
    writeFileSync(join(files,'opaque'),syntheticPdf(['First marker','Second marker']))
    writeFileSync(join(files,'opaque-sheet'),book());writeFileSync(join(files,'note.md'),'example')
    const group=await a.inputs(payload([['opaque-sheet','file'],['a.png','image'],['note.md','document']]))
    assert.deepEqual(JSON.parse(group.content.split('\n').at(-1)!).map((i:any)=>i.kind),['xlsx','image','text'])
    assert.ok(!group.content.includes(files));assert.equal(group.images.length,1)
    for(const kind of ['file','document']){
      const mixed=await a.inputs(payload([['b.jpg','photo'],['opaque',kind],['a.png','image']]))
      const manifest=JSON.parse(mixed.content.split('\n').at(-1)!)
      assert.deepEqual(manifest.map((x:any)=>x.kind),['image','pdf','image'])
      assert.equal(mixed.images.length,2);assert.equal(manifest[1].pages[1].text,'Second marker')
      assert.equal(manifest[1].truncated,false);assert.ok(!mixed.content.includes(files))
    }
  }finally{rmSync(root,{recursive:true,force:true})}
})
test('Poppler page and text budgets are explicit; blank/invalid PDFs never become successful empty prompts',async()=>{
  const b=syntheticPdf(Array.from({length:50},(_,i)=>'Page '+(i+1)))
  const cap=await pdfExcerpt(b,60000);assert.equal(cap.pages.length,48);assert.equal(cap.truncated,true)
  const text=await pdfExcerpt(b,3);assert.equal(text.used,3);assert.ok(text.truncated)
  await assert.rejects(pdfExcerpt(syntheticPdf(['']),60000),/没有可提取的文字/)
  await assert.rejects(pdfExcerpt(Buffer.from('%PDF-1.4\nnot a pdf'),60000),/PDF 无法读取/)
})
