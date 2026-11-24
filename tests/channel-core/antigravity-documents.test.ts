import test from 'node:test'
import assert from 'node:assert/strict'
import {documentExcerpt as read} from '../../channels/core/src/attachment-documents.ts'
import {archive,word,book,slides} from './office-fixture.ts'
test('Word, slide order, spreadsheet coordinates, inline/shared strings and cached formulas',async()=>{
  const w=await read(word(),'opaque',1000);assert.equal(w.kind,'docx');assert.match(w.text,/OFFICE_FIXTURE/)
  const b=await read(book(),'book.xlsx',1000);assert.equal(b.text,'[Sheet Example]\nA1=shared\nB2=inline\nC2=2 [cached]\nD3=[formula: no cached value]\n')
  assert.equal((await read(slides(),'opaque',1000)).text,'[Slide 1]\nfirst\n[Slide 2]\nsecond\n')
  const z=await read(archive({'dir/demo.txt':'never-extracted'}),'archive.zip',1000)
  assert.equal(z.kind,'zip');assert.equal(z.text,'dir/demo.txt\n')
  assert.deepEqual(await read(word(),'opaque',4),{kind:'docx',text:'OFFI',truncated:true})
})
test('text: UTF-8 and BOM UTF-16; extensions and extensionless resources; evidence bounded',async()=>{
  for(const name of ['file.csv','file.md','file.json','file.yaml','file.py','opaque']){
    assert.deepEqual(await read(Buffer.from('甲乙丙'),name,2),{kind:'text',text:'甲乙',truncated:true})
  }
  assert.equal((await read(Buffer.from('\ufeff甲乙','utf16le'),'a.tsv',10)).text,'甲乙')
  await assert.rejects(read(Buffer.from('x'),'a.txt',0),/分开发送/)
  for(const bytes of [Buffer.from([0,1,2]),Buffer.from([0xff,0x33]),Buffer.from(' ')]){
    await assert.rejects(read(bytes,'opaque',10),/格式不支持/)
  }
})
test('malformed, mislabelled, legacy binary, prohibited XML and unsafe archive paths fail closed',async()=>{
  await assert.rejects(read(Buffer.from('pretend'),'a.pdf',10),/格式不支持/)
  await assert.rejects(read(Buffer.from('pretend'),'a.doc',10),/格式不支持/)
  await assert.rejects(read(word(),'pretend.xlsx',10),/读取失败/)
  await assert.rejects(read(Buffer.from('504b0304','hex'),'a.zip',10),/读取失败/)
  await assert.rejects(read(archive({'../outside':'not used'}),'a.zip',10),/读取失败/)
  await assert.rejects(read(word('<!DOCTYPE doc><doc><p><t>reject</t></p></doc>'),'a.docx',10),/读取失败/)
})
