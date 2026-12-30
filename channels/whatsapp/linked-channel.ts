import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { InboundDispatch, Platform } from '../core/src/platform.ts'
import type { FileReceipt, Original } from '../core/src/outbound.ts'
import { WhatsAppProgress } from './progress.ts'
import { parseRoutingPrefix, applyStickyRouting } from '../core/src/routing.ts'
import { totalTargetCount } from '../core/src/targets.ts'

type Event = {account?:string, lid?:string, qr?:string, closed?:number, fatal?:string, skippedHistory?:number}
interface Device {
  connect(): Promise<void>
  close(): Promise<void>
  save(): Promise<void>
  online(): boolean
  lookup(lid:string): Promise<string|null>
  send(jid:string,text:string): Promise<boolean>
  preview?(jid:string,text:string): Promise<unknown>
  edit?(jid:string,key:any,text:string): Promise<boolean>
  document?(jid:string,file:Original,caption:string): Promise<string>
  typing(key:any): Promise<void>
  media(message:any): Promise<AsyncIterable<Uint8Array>>
}
export type Driver = (options:{
  file:string, login:boolean, selfChat?:boolean, update:(event:Event)=>void, incoming:(message:any)=>void
}) => Promise<Device>
type Store = (cache:string, item:any, data:Buffer)=>Promise<string>
type Route = {last?:string, selfSticky?:boolean, seen:string[], next:number, numbers:Record<string,number>}
const selfFrame='[KA]'
type Link = {file:string, since:number, identity:string}
const hash = (s:string)=>createHash('sha256').update(s).digest('hex')
const key = (s:unknown)=>typeof s==='string' && /^\+[1-9]\d{6,14}$/.test(s) ? s.slice(1)+'@s.whatsapp.net' : ''
const normalize = (jid:unknown)=>typeof jid==='string' ? jid.replace(/:\d+@/,'@') : ''
// shouldIgnoreJid sees wire addresses before Baileys cleanMessage. Match its
// device/agent and hosted aliases, but never compare bare numbers across PN/LID
// namespaces or accept partial matches on malformed identifiers.
function selfAddress(jid:unknown) {
  const match=typeof jid==='string' && /^(\d+)(?:_\d+)?(?::\d+)?@(s\.whatsapp\.net|hosted|lid|hosted\.lid)$/.exec(jid)
  if (!match) return ''
  return match[1]+(match[2].endsWith('lid')?'@lid':'@s.whatsapp.net')
}
export function ownAddress(jid:unknown, account:unknown, lid:unknown) {
  const address=selfAddress(jid)
  return !!address && address===selfAddress(address.endsWith('@lid')?lid:account)
}

function payload(m:any) {
  const outer=m?.message?.ephemeralMessage?.message ?? m?.message
  const content=outer?.documentWithCaptionMessage?.message ?? outer
  const type=types.find(kind=>content?.[kind+'Message'])
  const item=type ? content[type+'Message'] : undefined
  const text=item ? item.caption ?? '' : content?.conversation ?? content?.extendedTextMessage?.text
  return {type,item,text}
}
const types = ['image','document','audio','video','sticker']
const maxFile = 32 * 1024 * 1024

function privateFile(path:string) {
  try {
    const st=lstatSync(path)
    if (!st.isFile() || st.uid!==process.getuid?.() || st.nlink!==1 || st.mode&0o077) throw Error()
    return true
  } catch(e:any) {
    if (e.code==='ENOENT') return false
    throw Error('Unsafe WhatsApp state')
  }
}

function write(file:string, value:unknown) {
  const temp=file+'.'+randomUUID()
  writeFileSync(temp,JSON.stringify(value),{flag:'wx',mode:0o600,flush:true})
  renameSync(temp,file)
}

function bounded<T>(task:Promise<T>, ms=30_000) {
  let timer:NodeJS.Timeout
  return Promise.race([task,new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>reject(Error('timeout')),ms)
  })]).finally(()=>clearTimeout(timer))
}

export class LinkedChannel implements Platform {
  readonly name='whatsapp'
  readonly replyToolDescription='Reply to the configured WhatsApp contact only (chat_id=owner).'
  private owner:string
  private service:string
  private selfChat:boolean
  private lid?:string
  private identity:string
  private root:string
  private cache:string
  private routeFile:string
  private linkFile:string
  private ready:()=>boolean
  private route:Route
  private since=0
  private driver:Driver
  private store:Store
  private device?:Device
  private release?:()=>void
  private status='starting'
  private recent=''
  private inbound={notify:0,append_ignored:0,offline:0,identity_rejected:0,no_payload:0,
    echo_ignored:0,invalid:0,before_pairing:0,duplicate:0,accepted:0}
  private disconnects=0
  private failures=0
  private pending=0
  private intake?: {queue_ms:number; ready_ms:number; media_ms:number}
  private queue=Promise.resolve()
  private outgoing=Promise.resolve()

  constructor(dir:string, state:string, secret:any, driver:Driver, store:Store, ready = ()=>totalTargetCount()>0, selfChat=false) {
    this.ready=ready
    if (typeof selfChat!=='boolean') throw Error('Invalid self-chat setting')
    this.selfChat=selfChat
    this.owner=key(secret?.owner_number)
    this.service=selfChat ? this.owner : key(secret?.service_number)
    if (!this.service || !this.owner || (selfChat ? secret.service_number!==undefined : this.service===this.owner))
      throw Error('Invalid linked-device mode or numbers')
    this.identity=hash(selfChat ? 'self-chat/'+this.owner : this.owner+'/'+this.service)
    this.driver=driver
    this.store=store
    this.cache=join(dir,'attachments')
    this.root=resolve(state)
    mkdirSync(this.root,{recursive:true,mode:0o700})
    const st=lstatSync(this.root)
    if (!st.isDirectory() || realpathSync(this.root)!==this.root ||
        st.uid!==process.getuid?.() || st.mode&0o077) throw Error('Unsafe state directory')
    this.linkFile=join(this.root,'link.json')
    this.routeFile=join(this.root,'routes.json')
    this.route=privateFile(this.routeFile)?JSON.parse(readFileSync(this.routeFile,'utf8')):
      {seen:[],next:1,numbers:{}}
    if (!Array.isArray(this.route.seen) || !Number.isSafeInteger(this.route.next) ||
        !this.route.numbers) throw Error('Invalid route state')
    // Older command-only self chats saved a target but never used it for
    // follow-ups. Do not implicitly opt existing notes into forwarding.
    if (this.selfChat && this.route.selfSticky!==true) this.route.last=undefined
  }

  // Hold a separate database lock across the socket lifetime. It also
  // releases on SIGKILL and excludes a concurrent interactive login on macOS.
  private async lock() {
    const { DatabaseSync }=await import('node:sqlite')
    const file=join(this.root,'lease.db')
    privateFile(file)
    const db=new DatabaseSync(file)
    try { db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE') }
    catch { db.close(); throw Error('Linked session busy') }
    this.release=()=>{db.close(); this.release=undefined}
  }

  private current():Link|undefined {
    if (!privateFile(this.linkFile)) return
    const s=JSON.parse(readFileSync(this.linkFile,'utf8'))
    if (s.identity!==this.identity || !/^device-[a-f0-9-]{36}\.db$/.test(s.file) ||
        !Number.isSafeInteger(s.since) || !privateFile(join(this.root,s.file))) throw Error('Check session binding')
    return s
  }

  async login(display:(qr:string)=>Promise<void>) {
    await this.lock()
    const name='device-'+randomUUID()+'.db'
    const file=join(this.root,name)
    let candidate:Device|undefined, accepted=false
    try {
      this.current() // do not repurpose a different user's directory
      let reject!:(e:Error)=>void
      const stop=new Promise<never>((_,fail)=>{reject=fail})
      let verified=false
      const update=(e:Event)=>{
        if (e.qr) void display(e.qr).catch(()=>reject(Error()))
        if (e.fatal) reject(Error())
        if (e.account!==undefined) {
          verified=(this.selfChat?selfAddress(e.account):normalize(e.account))===this.service
          if (!verified) reject(Error())
        }
      }
      candidate=await this.driver({file,login:true,selfChat:this.selfChat,update,incoming:()=>{}})
      await bounded(Promise.race([candidate.connect(),stop]),120_000)
      if (!verified || !candidate.online()) throw Error()
      await candidate.save()
      await candidate.close()
      candidate=undefined
      if (!privateFile(file)) throw Error()
      write(this.linkFile,{file:name,since:Math.floor(Date.now()/1000),identity:this.identity})
      accepted=true
    } finally {
      try { await candidate?.close() } finally {
        if (!accepted) for (const ext of ['','-wal','-shm','-journal']) {
          try { unlinkSync(file+ext) } catch {}
        }
        this.release?.()
      }
    }
  }

  private persist(update:Partial<Route>) {
    const next={...this.route,...update}
    write(this.routeFile,next)
    this.route=next
  }

  numbering() {
    return {numbers:this.route.numbers,next:this.route.next,
      persist:(numbers:Record<string,number>,next:number)=>this.persist({numbers,next})}
  }

  instructions(name:string,number:number) {
    return 'WhatsApp '+name+' (#'+number+'). For source=cc use send_to_channel to from_channel. '+
      'For owner DMs reply only to chat_id="owner". Read original attachments at attachment_path.'
  }

  resolveReplyTarget(id:string) {return !id || id==='owner' ? 'owner':null}
  isSelf(message:any) {
    const k=message?.key
    if (!this.selfChat) return normalize(k?.remoteJid)===this.owner && k?.fromMe===false
    const own=(jid:unknown)=>ownAddress(jid,this.owner,this.lid)
    return k?.fromMe===true && !k.participant && !k.participantAlt && !message.broadcast &&
      own(k.remoteJid) && (k.remoteJidAlt==null || own(k.remoteJidAlt))
  }

  async startInbound(dispatch:InboundDispatch) {
    try {
      await this.lock()
      const link=this.current()
      if (!link) {this.status='pairing_required'; this.release?.(); return}
      this.since=link.since
      const update=(e:Event)=>{
        if (this.status==='stopped') return
        if (e.skippedHistory!==undefined) this.inbound.append_ignored+=e.skippedHistory
        if (e.fatal || (e.account!==undefined && (this.selfChat?selfAddress(e.account):normalize(e.account))!==this.service)) {
          this.status=e.fatal ?? 'wrong_service_number'
          void this.device?.close().catch(()=>{})
          this.device=undefined
          return
        }
        if (e.account!==undefined) {this.lid=e.lid; this.status='connected'}
        if (e.closed!==undefined && this.device) {
          this.disconnects++
          this.status=e.closed===440?'session_replaced':
            [401,516].includes(e.closed)?'pairing_required':
              [403,411].includes(e.closed)?'access_denied':'reconnecting'
        }
      }
      this.device=await this.driver({file:join(this.root,link.file),login:false,selfChat:this.selfChat,update,
        incoming:m=>{ void this.enqueue(m,dispatch) }})
      // Baileys reconnects with our backoff policy; never create a second socket.
      await this.device.connect()
    } catch {
      if (this.status==='starting') this.status='session_unavailable'
    }
  }

  async stopInbound() {
    this.status='stopped'
    const device=this.device
    this.device=undefined
    try {await device?.close()} finally {this.release?.()}
  }

  private online() {
    return this.status==='connected' && this.device?.online()===true
  }

  statusFields() {
    const connected=this.online()
    return {ok:connected,transport:'baileys',self_chat:this.selfChat,paired:connected,
      connection:this.status==='connected' && !connected?'disconnected':this.status,
      inbound_health:connected?'healthy':this.status==='starting'?'starting':'degraded',
      disconnects_total:this.disconnects, delivery_failures_total:this.failures,
      ...(this.selfChat?{self_inbound:{...this.inbound,lid_ready:selfAddress(this.lid).endsWith('@lid')}}:{}),
      last_message_at:this.recent, pending_messages:this.pending, last_intake_timing:this.intake}
  }

  private frame(text:string) { return this.selfChat ? selfFrame+' '+text : text }

  async startStream(target:string, text:string, context?: {signal: AbortSignal}) {
    const device=this.device
    if (target!=='owner' || !this.online() || !device?.preview || !device.edit) throw Error('preview unavailable')
    let key=await bounded(device.preview(this.owner,this.frame(text)),4_000)
    if (!key) throw Error('preview unavailable')
    return new WhatsAppProgress(text, body => {
      if (!this.online() || this.device!==device) return Promise.resolve(false)
      return bounded(device.edit!(this.owner,key,this.frame(body)),6_000)
    },context?.signal,async body=>{
      if (!this.online() || this.device!==device || context?.signal.aborted) return false
      key=await bounded(device.preview!(this.owner,this.frame(body)),4_000)
      return !!key
    })
  }
  updateStream(handle:WhatsAppProgress, text:string) { return handle.update(text) }
  async finishStream(handle:WhatsAppProgress, text:string) {
    return handle.finish(text,()=>this.send('owner',text))
  }

  async sendOriginal(target:string, file:Original):Promise<FileReceipt> {
    if (target!=='owner' || !this.online() || !this.device?.document) return 'rejected'
    const work=this.outgoing.then(async()=>{
      if (!this.online()) throw Error()
      const id=await bounded(this.device!.document!(this.owner,file,this.frame('原件')),60_000)
      if (!id) return false
      if (this.selfChat) this.persist({seen:[...this.route.seen.slice(-1023),hash(id)]})
      return true
    })
    this.outgoing=work.then(()=>{},()=>{})
    try {
      if (await work) return 'accepted'
      this.failures++
      return 'rejected'
    }
    catch {this.failures++; return 'unknown'}
  }

  async send(target:string, text:string) {
    if (target!=='owner' || !text.trim()) return 'WhatsApp: invalid destination or text'
    const work=this.outgoing.then(async()=>{
      const chars=Array.from(text)
      // Echoes from linked devices can also be fromMe=true. Frame *each*
      // chunk, including command-looking text and multi-part replies.
      const prefix=this.selfChat?selfFrame+' ':''
      const size=4096-prefix.length
      for(let i=0;i<chars.length;i+=size) {
        if (!this.online() || !await bounded(this.device!.send(this.owner,prefix+chars.slice(i,i+size).join('')))) {
          throw Error()
        }
      }
    })
    this.outgoing=work.catch(()=>{})
    try { await work; return null }
    catch { this.failures++; return 'WhatsApp: send not confirmed' }
  }

  private async allowed(m:any) {
    const k=m?.key
    if (!k || k.participant || !k.id || typeof k.id!=='string' ||
        k.id.length>256 || m.broadcast) return false
    if (this.selfChat) return this.isSelf(m)
    if (k.fromMe!==false || normalize(k.remoteJid)===this.service) return false
    const jid=normalize(k.remoteJid), alt=normalize(k.remoteJidAlt)
    if (jid===this.owner) return !alt || /^\d+@lid$/.test(alt) || alt===this.owner
    if (!/^\d+@lid$/.test(jid) || (alt && alt!==this.owner)) return false
    // Never equate a LID's digits with a telephone number. Only use the
    // alternate address on the envelope or Baileys' authenticated LID store.
    const mapped=normalize(await bounded(this.device!.lookup(jid),5000))
    return mapped ? mapped===this.owner : alt===this.owner
  }

  async fetchAttachment({message,item}:any) {
    try {
      const size=Number(item.fileLength)
      if (!Number.isSafeInteger(size) || size<=0 || size>maxFile || item.fileSha256?.length!==32) return ''
      const chunks:Uint8Array[]=[]
      let count=0
      const stream=await this.device!.media(message)
      for await (const chunk of stream) {
        count+=chunk.byteLength
        if (count>size) return ''
        chunks.push(chunk)
      }
      const bytes=Buffer.concat(chunks,count)
      if (count!==size || !createHash('sha256').update(bytes).digest().equals(item.fileSha256)) return ''
      return await this.store(this.cache,{filename:item.fileName,mime_type:item.mimetype},bytes)
    } catch { return '' }
  }

  private enqueue(m:any,dispatch:InboundDispatch) {
    const stats=this.inbound
    if (this.selfChat) {
      stats.notify++
      if (!this.online()) {stats.offline++; return}
      if (!this.isSelf(m)) {stats.identity_rejected++; return}
      const {text,item}=payload(m)
      if (typeof text!=='string' || (!item && !text.trim())) {stats.no_payload++; return}
      // The linked phone and our own replies both use fromMe. Suppress every
      // framed reply chunk before parsing, even across restarts and new IDs.
      if (text.trimStart().startsWith(selfFrame)) {stats.echo_ignored++; return}
    } else {
      if (!this.online() || m?.key?.fromMe!==false) return
      const jid=normalize(m.key.remoteJid)
      if (jid!==this.owner && !/^\d+@lid$/.test(jid)) return
    }
    if (this.pending>=128) {this.failures++; return}
    this.pending++
    const received=performance.now()
    this.queue=this.queue.then(()=>this.receive(m,dispatch,received))
      .catch(()=>{this.failures++}).finally(()=>{this.pending--})
    return this.queue
  }

  private async receive(m:any,dispatch:InboundDispatch,received:number) {
    const queued=performance.now()-received
    const timestamp=Number(m?.messageTimestamp)
    if (!m?.message || m.key?.isViewOnce || !Number.isSafeInteger(timestamp)) {this.inbound.invalid++; return}
    if (timestamp<this.since) {this.inbound.before_pairing++; return}
    if (!await this.allowed(m)) {this.inbound.invalid++; return}
    const id=hash(m.key.id)
    if (this.route.seen.includes(id)) {this.inbound.duplicate++; return}
    // Never unpack view-once, edited, protocol, reaction or quoted content.
    const {type,item,text}=payload(m)
    if (typeof text!=='string' || (!item && !text.trim())) return
    if (item?.viewOnce) {this.inbound.invalid++; return}
    const parsed=parseRoutingPrefix(text)
    const route=applyStickyRouting(parsed,this.route.last)
    // One atomic commit for the reserved message ID and the selected mate.
    this.persist({seen:[...this.route.seen.slice(-1023),id],last:route.lastTarget,
      ...(this.selfChat ? {selfSticky:true} : {})})
    this.recent=new Date().toISOString()
    this.inbound.accepted++
    const waiting=performance.now()
    const notify=route.rawTargets.length && (parsed.body.trim() || item)
    for (let i=0;i<120 && !this.ready() && this.device;i++) {
      if (!i && notify) void this.send('owner','… 正在等待工作台上线。')
      await delay(500)
    }
    if (!this.ready() || !this.device) {
      this.failures++
      await this.send('owner','No mates online yet. Please retry.')
      return
    }
    // No destination yet: let the common dispatcher prompt for one, without
    // downloading or persisting an unaddressed personal attachment.
    if (!route.rawTargets.length) {
      await dispatch([], '', {chat_id:'owner',message_id:id})
      return
    }
    if (!this.selfChat) void this.device.typing(m.key).catch(()=>{})
    const downloading=performance.now()
    const slow=item?setTimeout(()=>{void this.send('owner','… 正在接收附件。')},1500):undefined
    let path=''
    try { if (item) path=await this.fetchAttachment({message:m,item}) }
    finally {clearTimeout(slow)}
    this.intake={queue_ms:Math.round(queued),ready_ms:Math.round(downloading-waiting),
      media_ms:Math.round(performance.now()-downloading)}
    if (item && !path) {
      this.failures++
      await this.send('owner','附件下载或校验失败（上限 32 MiB），未投递，请重发。')
      return
    }
    await dispatch(route.rawTargets,parsed.body || (type?'['+type+']':''),
      {chat_id:'owner',message_id:id,
        ...(type && !parsed.body ? {attachment_placeholder:true} : {}),
        ...(!parsed.matched && parsed.body!==text ? {literal_text:true} : {})},type?[{path,kind:type,messageId:id}]:[])
  }
}
