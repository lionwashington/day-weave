// Loaded only by the sandbox esbuild alias. The actual daemon never accepts
// injectable endpoint, QR, message, or login overrides from the environment.
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {writeFileSync,readFileSync,existsSync} from 'node:fs'
import {Readable} from 'node:stream'

export const DEFAULT_CONNECTION_CONFIG={logger:{child:()=>({})}}
const account='12025550102:1@s.whatsapp.net'
const owner='12025550101@s.whatsapp.net'
export async function useSqliteAuthState({dbPath}){
  const linked=existsSync(dbPath)
  if(linked)assert.equal(readFileSync(dbPath,'utf8'),'linked')
  return {state:{linked},saveCreds:async()=>writeFileSync(dbPath,'linked',{mode:0o600}),close:()=>{}}
}
export const downloadMediaMessage=async()=>Readable.from([Buffer.from([0,17,42,255])])

export default function create({shouldSyncHistoryMessage,autoConnect,auth,markOnlineOnConnect}){
  assert.equal(shouldSyncHistoryMessage({}),false)
  assert.equal(autoConnect,false)
  assert.equal(markOnlineOnConnect,false)
  const ev=new EventEmitter()
  const inject=m=>{
    const message=m.document?{documentMessage:{fileName:m.document.filename,fileLength:4,
      fileSha256:Buffer.from(m.document.sha256,'base64'),caption:m.document.caption}}:{conversation:m.text.body}
    const item={messageTimestamp:Number(m.timestamp),key:{id:m.id,remoteJid:owner,fromMe:false},message}
    // Denied chat, historical replay, outgoing echo, genuine DM, duplicate.
    ev.emit('messages.upsert',{type:'append',messages:[{...item,key:{...item.key,id:'history'}}]})
    ev.emit('messages.upsert',{type:'notify',messages:[
      {...item,key:{...item.key,id:'stranger',remoteJid:'12025550103@s.whatsapp.net'}},
      {...item,key:{...item.key,id:'own',fromMe:true}},item,item]})
  }
  return {
    user:{id:account},ev,ws:{isOpen:true},status:'open',
    async connect(){
      if(!auth.linked)ev.emit('connection.update',{qr:'fixture-only'})
      else process.on('message',inject)
      ev.emit('creds.update',{})
      ev.emit('connection.update',{connection:'open'})
    },
    async destroy(){process.off('message',inject)},
    async readMessages(){},async sendPresenceUpdate(){},
    async sendMessage(jid,{text}){
      assert.equal(jid,owner)
      process.send({to:'user:101',text:{body:text}})
      return {key:{id:'ok'}}
    }
  }
}
