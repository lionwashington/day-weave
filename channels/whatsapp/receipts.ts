// sendMessage resolves on local socket write, not server acceptance. Register
// before sending: fast ACKs may beat the local promise. No automatic replay.
type Key = {id?: string|null}
type Entry = {jid:string; reply:(accepted:boolean)=>void; unknown:()=>void}
export class Receipts {
  private pending = new Map<string,Entry>()
  ack(attrs: {id?:string; from?:string; error?:string}, content?:unknown) {
    if (!attrs?.id || typeof attrs.from !== 'string') return
    const entry = this.pending.get(attrs.id)
    if (!entry || entry.jid !== attrs.from.replace(/:\d+@/,'@')) return
    // Baileys accepts neither an error attribute nor a nested error node.
    const rejected = !!attrs.error || (Array.isArray(content) && content.some(child=>child?.tag==='error'))
    entry.reply(!rejected)
  }
  close() {
    for (const entry of this.pending.values()) entry.unknown()
  }
  confirm(jid:string,id:string,ms:number,send:()=>Promise<{key:Key}|undefined>) {
    return new Promise<Key|null>((resolve,reject)=>{
      if (!id || this.pending.has(id)) return reject(Error('send outcome unknown'))
      let key:Key|undefined, confirmed=false, settled=false
      const finish = (result?:Key|null) => {
        if (settled) return
        settled=true
        clearTimeout(timer)
        this.pending.delete(id)
        if (result===undefined) reject(Error('send outcome unknown'))
        else resolve(result)
      }
      const unknown=()=>finish()
      const timer=setTimeout(unknown,ms)
      this.pending.set(id,{jid,unknown,reply(ok){
        if (!ok) return finish(null)
        confirmed=true
        if (key) finish(key)
      }})
      try {
        send().then(sent=>{
          if(sent?.key?.id!==id) return unknown()
          key=sent.key
          if (confirmed) finish(key)
        },unknown)
      } catch { unknown() }
    })
  }
}
