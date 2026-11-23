import {request} from 'node:http'
import {createInterface} from 'node:readline'
import {open,realpath} from 'node:fs/promises'
import {constants} from 'node:fs'
import {join,sep} from 'node:path'
import {randomUUID} from 'node:crypto'
import type {RuntimeTargetMessage} from './targets.ts'
import type {CodexChannelEvent} from './codex/channel-target.ts'

export function callHost(socketPath:string, path:string, generation:string, body?:unknown) {
  return new Promise<import('node:http').IncomingMessage>((ok,no)=>{
    const r=request({socketPath,path,method:body===undefined?'GET':'POST',headers:{'x-workshop-generation':generation,'content-type':'application/json'}},res=>{
      if(res.statusCode!==200){res.resume();no(new Error('Antigravity host refused request'));return}ok(res)
    })
    r.on('error',no);r.setTimeout(path==='/turn'?180000:2500,()=>r.destroy(new Error('host timeout')))
    r.end(body===undefined?undefined:JSON.stringify(body))
  })
}
async function inspect(socket:string,generation:string,path='/status'){
  const response=await callHost(socket,path,generation,path==='/status'?undefined:{})
  let buf='';for await(const b of response){buf+=b;if(buf.length>8192)throw Error('invalid host status')}
  const s=JSON.parse(buf)
  if(s.generation!==generation||!s.alive||typeof s.id!=='string'||!s.id||typeof s.cwd!=='string'||!s.cwd.startsWith('/')||
     !/^gemini[-.][a-z0-9._-]+$/i.test(s.model))throw Error('invalid host identity')
  return s
}
export class AntigravityTarget {
  readonly runtime='antigravity'
  pending=0;lastSeen=Date.now(); closed=false; tail=Promise.resolve()
  private activeSource:RuntimeTargetMessage|null=null
  hasActiveDelivery(chat:string,fallback:string){return !!this.activeSource&&(this.activeSource.meta.chat_id||fallback)===chat}
  readonly name:string;readonly socket:string;readonly generation:string
  readonly registration:{threadId:string,cwd:string,model:string};readonly attachments:string
  readonly onEvent:(event:CodexChannelEvent,source:RuntimeTargetMessage)=>Promise<void>
  constructor(name:string,socket:string,generation:string,registration:{threadId:string,cwd:string,model:string},attachments:string,onEvent:AntigravityTarget['onEvent']){
    this.name=name;this.socket=socket;this.generation=generation;this.registration=registration;this.attachments=attachments;this.onEvent=onEvent
  }
  static async discover(name:string,socket:string,generation:string){const s=await inspect(socket,generation);if(s.name!==name)throw Error('wrong mate');return s}
  async freeze(){const s=await inspect(this.socket,this.generation,'/freeze');if(s.busy||!s.frozen)throw Error('mate is busy')}
  async unfreeze(){await inspect(this.socket,this.generation,'/unfreeze')}
  isAlive(){return !this.closed&&Date.now()-this.lastSeen<12000}
  isBusy(){return this.pending!==0}
  modelStatus(){return {observed_model:this.registration.model}}
  async inputs(source:RuntimeTargetMessage){
    const files=source.attachments?.length?source.attachments:source.meta.attachment_path?[{path:source.meta.attachment_path,kind:source.meta.attachment_kind}]:[]
    const images=[];let total=0
    if(files.length>10)throw Error('too many attachments')
    for(const f of files){
      const root=await realpath(this.attachments),path=await realpath(f.path)
      if(!path.startsWith(root+sep)||!['image','photo','sticker'].includes(f.kind))throw Error('unsupported attachment')
      const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
      try{const st=await fd.stat();total+=st.size
        if(!st.isFile()||total>10*1024*1024)throw Error('attachment limit')
        const b=await fd.readFile();const mimeType=b.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?'image/png':b.subarray(0,3).toString('hex')==='ffd8ff'?'image/jpeg':
          b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP'?'image/webp':null
        if(!mimeType)throw Error('unsupported image');images.push({type:'image',mimeType,data:b.toString('base64')})
      }finally{await fd.close()}
    }return images
  }
  deliver(source:RuntimeTargetMessage){
    this.pending++
    const run=async()=>{
      const turnId=randomUUID(),threadId=this.registration.threadId
      try{
        if(!this.isAlive())throw Error('host offline')
        this.activeSource=source
        const res=await callHost(this.socket,'/turn',this.generation,{content:source.content,images:await this.inputs(source)})
        let started=false,done=false
        for await(const line of createInterface({input:res})){
          const v=JSON.parse(line)
          if(v.kind==='start'&&!started){started=true;await this.onEvent({type:'turn-started',threadId,turnId},source)}
          else if(started&&!done&&v.kind==='delta'&&typeof v.text==='string')await this.onEvent({type:'text-delta',turnId,threadId,delta:v.text},source)
          else if(started&&!done&&v.kind==='final'&&typeof v.text==='string'&&v.text.trim()){done=true;await this.onEvent({type:'final',turnId,threadId,text:v.text},source);return}
          else throw Error('incomplete ACP turn')
        }throw Error('missing final')
      }catch{await this.onEvent({type:'error',threadId,turnId,error:Error('Antigravity request incomplete; not retried')},source);throw Error('Antigravity delivery unconfirmed')}
      finally{this.activeSource=null;this.pending--}
    }
    const result=this.tail.then(run);this.tail=result.catch(()=>{});return result
  }
}
