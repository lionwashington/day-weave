import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AntigravityTarget} from '../../channels/core/src/antigravity-target.ts'
test('ordered, bounded image inputs: do not forward image filenames, unsupported media or symlink escapes',async()=>{
  const root=mkdtempSync(join(tmpdir(),'agy-images-')),files=join(root,'allowed');mkdirSync(files)
  try{
    const a=new AntigravityTarget('fixture','unused','gen',{cwd:root,threadId:'fixture',model:'gemini-test'},files,async()=>{})
    const jpg=Buffer.from('ffd8ff0011','hex'),png=Buffer.from('89504e470d0a1a0a1122','hex')
    writeFileSync(join(files,'b.jpg'),jpg);writeFileSync(join(files,'a.png'),png);writeFileSync(join(root,'outside'),jpg);symlinkSync(join(root,'outside'),join(files,'link'))
    const payload=(items:Array<[string,string]>)=>({content:'caption',meta:{},attachments:items.map(([p,kind])=>({path:join(files,p),kind}))})
    const inputs=await a.inputs(payload([['b.jpg','photo'],['a.png','image']]))
    assert.deepEqual(inputs.map(v=>[v.mimeType,v.data]),[['image/jpeg',jpg.toString('base64')],['image/png',png.toString('base64')]])
    assert.ok(!JSON.stringify(inputs).includes('b.jpg'))
    await assert.rejects(a.inputs(payload([['link','photo']])));await assert.rejects(a.inputs(payload([['a.png','audio']])))
    await assert.rejects(a.inputs(payload(Array(11).fill(['b.jpg','photo']))))
  }finally{rmSync(root,{recursive:true,force:true})}
})
