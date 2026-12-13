// Only owner ingress can mint an inbox path. No path supplied by MCP/HTTP
// metadata may opt into publishing or masquerade as an already staged file.
import {execFile,spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import {chmod,lstat,mkdtemp,realpath,rename,rm} from 'node:fs/promises'
import {homedir} from 'node:os'
import {basename,dirname,join,resolve} from 'node:path'
import type {RuntimeAttachment} from './targets.ts'

const home=process.env.KA_HOME || join(homedir(),'.knowledge-assistant')
const root=join(process.env.KA_STATE_DIR || join(home,'state'),'copyparty-inbox')
const spool=join(root,'private','spool')
const config=join(process.env.KA_CONFIG_DIR || join(home,'config'),'copyparty-inbox.json')
export const useInbox=existsSync(config)
const mac=process.platform==='darwin'
const python=process.env.KA_NATIVE_PYTHON || 'python3'
const helper=join(home,'shared','ops','copyparty-inbox.py')
const helperEnv={
  PATH:mac?'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin':'/usr/bin:/bin',
  KA_HOME:home, KA_STATE_DIR:dirname(root), KA_CONFIG_DIR:dirname(config),
}

// One bounded, read-only probe on demand. No polling loop, no private paths
// in status, and no synchronous FUSE operation on the HTTP event loop.
type Health={ready:boolean,checking?:boolean,server?:boolean,mount?:boolean,reserve_ok?:boolean,unavailable?:string[]}
let sample:{key:string,expires:number,value:Promise<Health>}|undefined
let probing=false
export function inboxHealth(names:string[]){
  if(!useInbox)return undefined
  const key=JSON.stringify([...names].sort())
  if(sample && sample.key===key && sample.expires>Date.now())return sample.value
  if(probing)return {ready:false,checking:true}
  const value=new Promise<Health>(resolve=>{
    // A failed FUSE request can stay in kernel wait even after SIGKILL.
    // Bound HTTP latency separately, and never spawn a backlog of probes.
    const deadline=setTimeout(()=>resolve({ready:false,checking:true}),700)
    probing=true
    const child=execFile(python,['-I',helper,'health'],{
      env:helperEnv,timeout:6000,killSignal:'SIGKILL',maxBuffer:65536,
    },(error,stdout)=>{
      clearTimeout(deadline)
      probing=false
      if(!error){
        try{
          const {ready,server,mount,reserve_ok,unavailable}=JSON.parse(stdout)
          if([ready,server,mount,reserve_ok].every(v=>typeof v==='boolean') &&
              Array.isArray(unavailable) && unavailable.every(n=>names.includes(n))){
            const result={ready:ready && server && mount && reserve_ok && !unavailable.length,server,mount,reserve_ok,unavailable}
            // A slow cold start need not block HTTP or poison the next
            // probe. Publish only validated results for this target set.
            if(sample?.key===key)sample={key,expires:Date.now()+3000,value:Promise.resolve(result)}
            resolve(result)
            return
          }
        }catch{/* stale mount or invalid result */}
      }
      if(sample?.key===key)sample=undefined
      resolve({ready:false})
    })
    child.stdin?.on('error',()=>resolve({ready:false}))
    child.stdin?.end(key)
  })
  sample={key,expires:Date.now()+3000,value}
  return value
}
const owned=new Map<string,string>()
const previews=new WeakMap<RuntimeAttachment,string>()
export const previewPath=(file:RuntimeAttachment)=>previews.get(file)
export const projected=(files:RuntimeAttachment[])=>files.length>0 && files.every(f=>previews.has(f))

async function remove(dir:string){
  await rm(dir,{recursive:true,force:true})
}

export async function downloadOriginal(fallback:string, fetch:(dir:string)=>Promise<string>){
  if(!useInbox)return fetch(fallback)
  let dir:string|undefined
  try{
    const st=await lstat(spool)
    if(!st.isDirectory()||st.uid!==process.getuid?.()||(st.mode&0o077)||await realpath(spool)!==spool)return ''
    dir=await mkdtemp(join(spool,'in-'))
    const result=await fetch(dir)
    if(!result)return ''
    const path=resolve(dir,result)
    if(dirname(path)!==dir || await realpath(path)!==path)return ''
    const s=await lstat(path)
    if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid?.())return ''
    await chmod(path,0o600)
    const chars=Array.from(basename(path).replace(/[^\p{L}\p{N}\p{M} ._-]/gu,'_')).slice(-110)
    while(Buffer.byteLength(chars.join(''))>190)chars.shift()
    const original=join(dir,randomUUID()+'-'+(chars.join('').trim()||'file'))
    await rename(path,original)
    owned.set(original,dir)
    dir=undefined
    return original
  }catch{return ''}
  finally{if(dir)await remove(dir)}
}

export async function releaseDownloads(files:RuntimeAttachment[]){
  for(const f of files){
    const dir=owned.get(f.path)
    if(dir){
      owned.delete(f.path)
      await remove(dir)
    }
  }
}

export async function publish(mate:string, files:RuntimeAttachment[]){
  if(!/^[a-z0-9_-]{1,64}$/.test(mate)||!files.every(f=>owned.has(f.path)))throw Error('untrusted attachment')
  await new Promise<void>((resolve,reject)=>{
    const child=spawn(python,['-I',helper,'put',mate],{
      env:helperEnv,
      stdio:['pipe','ignore','ignore'],timeout:60000,
    })
    child.on('error',reject)
    child.stdin.on('error',reject)
    child.stdin.end(JSON.stringify(files.map(f=>f.path)))
    child.on('close',code=>code===0?resolve():reject(Error('attachment not verified')))
  })
  return files.map(file=>{
    const name=basename(file.path)
    const out={...file,path:mac?join(root,'view',mate,name):join(root,'view',name)}
    // Antigravity inline previews are read on the daemon side; this host
    // path is intentionally absent from metadata and serialized messages.
    previews.set(out,mac?out.path:join(root,'private','mount',mate,name))
    return out
  })
}
