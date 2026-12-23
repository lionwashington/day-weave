// Loaded only by the sandbox esbuild alias. The actual daemon never accepts
// injectable endpoint, QR, message, or login overrides from the environment.
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {writeFileSync,readFileSync,existsSync} from 'node:fs'
import {Readable} from 'node:stream'

export const DEFAULT_CONNECTION_CONFIG={logger:{child:()=>({})}}
let sequence=0
export const generateMessageIDV2=()=>String(++sequence)
const account='12025550102:1@s.whatsapp.net'
const self=process.env.FIXTURE_SELF==='1'
const owner=self?'12025550102@s.whatsapp.net':'12025550101@s.whatsapp.net'
const me={id:account,lid:'731:1@lid'}
export async function useSqliteAuthState({dbPath}){
  const linked=existsSync(dbPath)
  if(linked)assert.equal(readFileSync(dbPath,'utf8'),'linked')
  return {state:{linked,creds:{me}},saveCreds:async()=>writeFileSync(dbPath,'linked',{mode:0o600}),close:()=>{}}
}
export const downloadMediaMessage=async()=>Readable.from([Buffer.from([0,17,42,255])])

export default function create({shouldSyncHistoryMessage,autoConnect,auth,markOnlineOnConnect,shouldIgnoreJid}){
  assert.equal(shouldSyncHistoryMessage({}),false)
  assert.equal(autoConnect,false)
  assert.equal(markOnlineOnConnect,false)
  const ev=new EventEmitter()
  if(self){
    for (const jid of [account,owner,'731@lid','731_1:2@lid','731:3@hosted.lid']) assert.equal(shouldIgnoreJid(jid),false)
    for (const jid of ['123@g.us','17@lid','12025550101@s.whatsapp.net']) assert.equal(shouldIgnoreJid(jid),true)
  }
  const inject=m=>{
    const message=m.document?{documentMessage:{fileName:m.document.filename,fileLength:4,
      fileSha256:Buffer.from(m.document.sha256,'base64'),caption:m.document.caption}}:{conversation:m.text.body}
    const item={messageTimestamp:Number(m.timestamp),key:{id:m.id,remoteJid:self?'731@lid':owner,fromMe:self},message}
    if(self) item.key.remoteJidAlt='12025550102_0:1@s.whatsapp.net'
    // Denied chat, historical replay, outgoing echo, genuine DM, duplicate.
    ev.emit('messages.upsert',{type:'append',messages:[{...item,key:{...item.key,id:'history'}}]})
    ev.emit('messages.upsert',{type:'notify',messages:[
      {...item,key:{...item.key,id:'stranger',remoteJid:'12025550103@s.whatsapp.net'}},
      {...item,key:{...item.key,id:'wrong-direction',fromMe:!self}},
      ...(self?[{...item,key:{...item.key,id:'echo'},message:{conversation:'[KA] secret-canary'}},
        {...item,key:{...item.key,id:'other-lid',remoteJid:'17@lid',remoteJidAlt:owner}}]:[]),
      item,item]})
  }
  const ws=Object.assign(new EventEmitter(),{isOpen:true})
  return {
    user:me,ev,ws,status:'open',
    async connect(){
      if(!auth.linked)ev.emit('connection.update',{qr:'fixture-only'})
      else process.on('message',inject)
      ev.emit('creds.update',{})
      ev.emit('connection.update',{connection:'open'})
    },
    async destroy(){process.off('message',inject)},
    async readMessages(){},async sendPresenceUpdate(){},
    async sendMessage(jid,{text,document,caption,edit},{messageId:id}){
      assert.equal(jid,owner)
      assert.ok(id)
      const ack=()=>ws.emit('CB:ack,class:message',{attrs:{id,from:jid}})
      if(edit) setTimeout(ack,10)
      else ack()
      if(document){
        if(self){
          assert.match(caption,/^\[KA\] /)
          ev.emit('messages.upsert',{type:'notify',messages:[{messageTimestamp:Math.floor(Date.now()/1000),
            key:{remoteJid:owner,fromMe:true,id:'echo-file'},message:{documentMessage:{caption}}}]})
        }
        process.send({original:[...document]})
        return {key:{id}}
      }
      if(self){
        assert.match(text,/^\[KA\] /)
        ev.emit('messages.upsert',{type:'notify',messages:[{messageTimestamp:Math.floor(Date.now()/1000),
          key:{remoteJid:owner,fromMe:true,id:'reply-'+Date.now()},message:{conversation:text}}]})
      }
      if(text.endsWith('…'))process.send({preview:true,edited:!!edit})
      else process.send({to:'user:101',text:{body:text},edited:!!edit})
      return {key:{id}}
    }
  }
}
