// An opt-in per mate. The protected Unix request fixes the actual task. The
// existing Channel only carries an opaque, single-use reference for delivery.
import {configured,localOptions} from '../../../../shared/ops/local-auth.mjs'
import {request} from 'node:http'
import {constants} from 'node:fs'
import {lstat,open,realpath} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {isAbsolute,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {scheduledInput} from '../../../../shared/ops/workflows/daily-brief.mjs'

const validMate=m=>typeof m==='string'&&/^[a-z0-9][a-z0-9_-]{0,63}$/.test(m)
const validWellness=w=>['ok','partial','failed','unavailable'].includes(w)
const prefix='/_workshop_local_job/'
export function localJobs(){
 const entries=new Map()
 return {
  issue(wellness,footer=''){
   if(!validWellness(wellness))throw Error('invalid_wellness')
   if(entries.size>=8)throw Error('busy')
   const key=prefix+randomUUID()
   entries.set(key,scheduledInput(wellness,footer))
   return key
  },
  take(key){
   if(typeof key!=='string'||!key.startsWith(prefix))return null
   const value=entries.get(key);entries.delete(key)
   if(!value)throw Error('invalid_local_job')
   return value
  },
  drop(key){return entries.delete(key)}
 }
}
export async function localBriefEnabled(config,mate){
 if(!isAbsolute(config)||!validMate(mate))return false
 const dir=join(config,'antigravity-tools')
 let f
 try{
  const d=await lstat(dir)
  if(!d.isDirectory()||d.uid!==process.getuid()||(d.mode&0o077)||await realpath(dir)!==dir)return false
  f=await open(join(dir,mate+'.local-cron'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  const s=await f.stat()
  return s.isFile()&&s.uid===process.getuid()&&(s.mode&0o077)===0&&s.size===12&&await f.readFile('utf8')==='daily-brief\n'
 }catch{return false}finally{await f?.close()}
}
const rpc=(options,body)=>new Promise((ok,no)=>{
 const req=request({...options,method:body?'POST':'GET',headers:{'content-type':'application/json',...options.headers}},res=>{
  let data='';res.setEncoding('utf8')
  res.on('error',no);res.on('data',s=>{data+=s;if(data.length>65536)res.destroy(Error('invalid_reply'))})
  res.on('end',()=>{try{if(res.statusCode!==200)throw Error('request_failed');ok(JSON.parse(data))}catch{no(Error('request_failed'))}})
 })
 req.on('error',no);req.end(body?JSON.stringify(body):undefined)
})
export async function deliverRef(port,mate,ref){
 const r=await rpc({...(configured()?localOptions('channel'):{hostname:'127.0.0.1',port}),path:'/api/runtimes/active/'+mate+'/deliver'},{content:ref})
 if(!r.ok||r.name!==mate)throw Error('channel_delivery_failed')
}
export async function submitLocalBrief(state,mate,wellness){
 if(!isAbsolute(state)||!validMate(mate)||!validWellness(wellness))throw Error('invalid_job')
 const dir=join(state,'antigravity'),socketPath=join(dir,mate+'.sock')
 const d=await lstat(dir),s=await lstat(socketPath)
 if(!d.isDirectory()||await realpath(dir)!==dir||!s.isSocket()||[d,s].some(x=>x.uid!==process.getuid()||(x.mode&0o077)))throw Error('unsafe_socket')
 const st=await rpc({socketPath,path:'/status'})
 if(!st.alive||st.name!==mate||!st.trusted_local_brief||typeof st.generation!=='string')throw Error('host_not_ready')
 const r=await rpc({socketPath,path:'/scheduled-brief',headers:{'x-workshop-generation':st.generation}},{wellness})
 if(r.ok!==true)throw Error('job_failed')
}
if(process.argv[1]&&import.meta.url===pathToFileURL(await realpath(process.argv[1]).catch(()=>process.argv[1])).href){
 try{await submitLocalBrief(process.env.KA_STATE_DIR,process.argv[2],process.argv[3])}
 catch{process.stderr.write('local scheduled brief failed; no fallback or replay\n');process.exitCode=1}
}
