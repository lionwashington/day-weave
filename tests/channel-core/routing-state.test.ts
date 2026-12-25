import './fixtures/isolated-channel.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {initNumbering,channelNumberOf,nameByNumber} from '../../channels/core/src/sessions.ts'

test('a rejected numbering write does not leak into numeric routing or skip a number',()=>{
  const original={first:1}
  let saves=0
  initNumbering(original,2,(numbers,next)=>{
    assert.equal(next,3)
    if(++saves===1)throw Error('unavailable')
    assert.deepEqual(numbers,{first:1,second:2})
  })
  assert.throws(()=>channelNumberOf('second'),/unavailable/)
  assert.equal(nameByNumber(2),null)
  assert.deepEqual(original,{first:1})
  assert.equal(channelNumberOf('second'),2)
  assert.equal(saves,2)
})

test('a legacy numbering snapshot without an up-to-date next counter cannot alias an existing mate',()=>{
  initNumbering({alpha:1,beta:3},1,()=>{})
  assert.equal(channelNumberOf('gamma'),4)
  assert.equal(nameByNumber(4),'gamma')
  assert.equal(nameByNumber(1),'alpha')
  assert.throws(()=>initNumbering({one:1,two:1},2,()=>{}),/numbering/)
})

test('Telegram does not reset a damaged cursor or replay another owner’s saved album',async()=>{
  const dir=process.env.KA_CONFIG_DIR!
  mkdirSync(dir,{recursive:true})
  process.env.KA_DAEMON_DATA_DIR=dir
  writeFileSync(join(dir,'secrets.yaml'),JSON.stringify({channels:{telegram:{owner_chat_id:'12345',token:'fixture'}}}))
  const {initTelegram}=await import('../../channels/telegram/telegram-platform.ts')
  const file=join(dir,'state.json')
  const saved=(sender:number)=>JSON.stringify({offset:3,pending_media_groups:{'12345:g':{
    mediaGroupId:'g',updates:[{update_id:2,message:{media_group_id:'g',chat:{id:12345},from:{id:sender},
      photo:[{file_id:'fixture',file_unique_id:'fixture'}]}}],
  }}})
  for(const raw of ['{','null','{}','{"offset":-1}','{"offset":7,"pending_media_groups":{"x":null}}',saved(34)]){
    writeFileSync(file,raw)
    assert.throws(initTelegram,/Telegram state/)
    assert.equal(readFileSync(file,'utf8'),raw)
  }
  writeFileSync(file,saved(12345))
  assert.equal(initTelegram().numbering.next,1)
})
