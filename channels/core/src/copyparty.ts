// Only owner ingress can mint an inbox path. No path supplied by MCP/HTTP
// metadata may opt into publishing or masquerade as an already staged file.
import {spawn} from 'node:child_process'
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
    const child=spawn('python3',['-I',join(home,'shared','ops','copyparty-inbox.py'),'put',mate],{
      env:{PATH:'/usr/bin:/bin',KA_HOME:home,KA_STATE_DIR:dirname(root),KA_CONFIG_DIR:dirname(config)},
      stdio:['pipe','ignore','ignore'],timeout:60000,
    })
    child.on('error',reject)
    child.stdin.on('error',reject)
    child.stdin.end(JSON.stringify(files.map(f=>f.path)))
    child.on('close',code=>code===0?resolve():reject(Error('attachment not verified')))
  })
  return files.map(file=>{
    const name=basename(file.path)
    const out={...file,path:join(root,'view',name)}
    // Antigravity inline previews are read on the daemon side; this host
    // path is intentionally absent from metadata and serialized messages.
    previews.set(out,join(root,'private','mount',mate,name))
    return out
  })
}
