// Keep all Baileys-specific dependencies behind this transport, never the
// Telegram/Lark or Agent API entry points.
import type { Driver } from './linked-channel.ts'
import { ownAddress } from './linked-channel.ts'
import { Receipts } from './receipts.ts'

export async function showQR(value: string) {
  const { default: qr } = await import('qrcode-terminal')
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error()
  qr.generate(value, {small:true}, (text:string) => {
    process.stdout.write('\x1b[2J\x1b[HWhatsApp → Linked devices → Link a device\n' + text + '\n')
  })
}

export function reconnect({statusCode, attempt, initiatedBy}: {
  statusCode?:number, attempt:number, initiatedBy:string
}) {
  if (initiatedBy === 'local' || [401,403,411,440,516].includes(statusCode ?? 0)) return false
  if (statusCode === 515 && attempt === 1) return 100
  return Math.min(60_000,1000 * 2 ** Math.min(attempt-1,6)) + Math.floor(Math.random()*500)
}

export const driver: Driver = async ({file, login, selfChat, update, incoming}) => {
  const {default:makeSocket, useSqliteAuthState, downloadMediaMessage,
    DEFAULT_CONNECTION_CONFIG, generateMessageIDV2} = await import('baileys')
  const db = await useSqliteAuthState({dbPath:file,driver:'node:sqlite'})
  const logger = DEFAULT_CONNECTION_CONFIG.logger.child({})
  logger.level = 'silent'
  try {
    const socket = makeSocket({
      autoConnect:false, auth:db.state, logger,
      reconnect, printQRInTerminal:false, syncFullHistory:false,
      shouldSyncHistoryMessage:()=>false, markOnlineOnConnect:false,
      emitOwnEvents:false, enableRecentMessageCache:false,
      shouldIgnoreJid:jid=>selfChat
        ? !ownAddress(jid,db.state.creds?.me?.id,db.state.creds?.me?.lid)
        : /@(g\.us|broadcast|newsletter)$/.test(jid),
      connectTimeoutMs:25_000, defaultQueryTimeoutMs:30_000,
      keepAliveIntervalMs:20_000,
    })
    const receipts = new Receipts()
    socket.ws.on('CB:ack,class:message', node => receipts.ack(node?.attrs,node?.content))
    function confirmed(jid:string,content:Parameters<typeof socket.sendMessage>[1],ms:number) {
      const messageId = generateMessageIDV2(socket.user?.id)
      return receipts.confirm(jid,messageId,ms,()=>socket.sendMessage(jid,content,{messageId}))
    }
    let failed = false
    const save = async () => {
      try { await db.saveCreds() }
      catch { failed=true; update({fatal:'session_write_failed'}) }
    }
    socket.ev.on('creds.update',save)
    socket.ev.on('connection.update',event=>{
      if (event.qr) update(login ? {qr:event.qr} : {fatal:'pairing_required'})
      if (event.connection==='close') {
        receipts.close()
        const reason=(event.lastDisconnect?.error as any)?.output?.statusCode
        update({closed:Number(reason)||0})
      }
      if (event.connection==='open') update({account:socket.user?.id ?? '',lid:socket.user?.lid})
    })
    if (!login) socket.ev.on('messages.upsert',event=>{
      if (event.type==='notify') for (const message of event.messages) incoming(message)
      else if (selfChat && event.type==='append') update({skippedHistory:event.messages.length})
    })

    return {
      connect:()=>socket.connect(),
      online:()=>socket.status==='open' && socket.ws.isOpen,
      async close() {
        receipts.close()
        try { await socket.destroy() }
        finally { db.close() }
      },
      async save() {
        await save()
        if (failed) throw new Error()
      },
      lookup:lid=>socket.signalRepository.lidMapping.getPNForLID(lid),
      async send(jid, text) {
        return !!await confirmed(jid,{text,linkPreview:null},29_000)
      },
      async preview(jid, text) {
        return confirmed(jid,{text,linkPreview:null},3_900)
      },
      async edit(jid, key, text) {
        return !!await confirmed(jid,{text,edit:key,linkPreview:null},5_900)
      },
      async document(jid, file, caption) {
        const sent = await confirmed(jid,{
          document:file.bytes, fileName:file.name, mimetype:'application/octet-stream', caption,
        },59_000)
        return sent?.id || ''
      },
      async typing(key) {
        await socket.readMessages([key])
        await socket.sendPresenceUpdate('composing',key.remoteJid)
      },
      media:message=>downloadMediaMessage(message,'stream',{options:{signal:AbortSignal.timeout(45_000)}}),
    }
  } catch {
    db.close()
    throw new Error('cannot initialize linked device')
  }
}
