// Scheduled preflight, never registered as an agent/MCP tool. No prompt or
// model-supplied parameters; stdout is a status enum, never the health data.
import {lstat,readFile,realpath,mkdtemp,rm} from 'node:fs/promises'
import {join,isAbsolute} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {loadPolicy} from './tool-gateway.mjs'
import {invokeDaily} from './daily-tools.mjs'

export async function refresh(mate,env,invoke=invokeDaily){
 if(!/^[a-z][a-z0-9_-]{0,63}$/.test(mate)||![env.KA_HOME,env.KA_CONFIG_DIR,env.KA_STATE_DIR].every(v=>typeof v==='string'&&isAbsolute(v)))return 'unavailable'
 const base=join(env.KA_STATE_DIR,'antigravity'),file=join(base,mate+'.antigravity.json')
 let temp
 try{
  const dir=await lstat(base),st=await lstat(file)
  if(!dir.isDirectory()||!st.isFile()||[dir,st].some(s=>s.uid!==process.getuid()||(s.mode&0o077))||st.size>16384)return 'unavailable'
  const bound=JSON.parse(await readFile(file,'utf8'))
  if(bound.mate!==mate||bound.runtime!=='antigravity'||!isAbsolute(bound.cwd))return 'unavailable'
  const cwd=await realpath(bound.cwd),policy=await loadPolicy(env.KA_CONFIG_DIR,mate,cwd)
  if(!policy?.skills.includes('daily-brief')||!policy.daily.includes('coros_wellness_refresh'))return 'unavailable'
  const home=policy.serviceHome|| (temp=await mkdtemp(join(tmpdir(),'brief-service-')))
  const result=JSON.parse(await invoke('coros_wellness_refresh',{}, {ka:env.KA_HOME,cwd,serviceHome:home}))
  return ['ok','partial','failed'].includes(result?.remote?.status)?result.remote.status:'failed'
 }catch{return 'failed'}finally{if(temp)await rm(temp,{recursive:true,force:true})}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(await realpath(process.argv[1]).catch(()=>process.argv[1])).href){
 process.stdout.write(await refresh(process.argv[2]||'',process.env)+'\n')
}
