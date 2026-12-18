// Fixed, operator-triggered daily workflow. Neither prompts nor models supply paths.
import {execFile} from 'node:child_process'
import {lstat,realpath,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join,isAbsolute} from 'node:path'
import {pathToFileURL} from 'node:url'
import {promisify} from 'node:util'
import {scheduledInput} from './daily-brief.mjs'
import {localStatus} from './brief-status.mjs'

const run=promisify(execFile)
const valid=(mate,env)=>typeof mate==='string'&&/^[a-z0-9][a-z0-9_-]{0,63}$/.test(mate)&&
  [env.KA_HOME,env.KA_CONFIG_DIR,env.KA_STATE_DIR].every(p=>typeof p==='string'&&isAbsolute(p))

async function context(runtime,mate,env){
 if(runtime==='antigravity'){
  const {scheduledAccess}=await import('../../../workshop/ops/runtimes/antigravity/scheduled-tools.mjs')
  return scheduledAccess(mate,env,'daily-brief','coros_wellness_refresh')
 }
 if(runtime!=='codex')return null
 // Never fall back to the cron cwd, the first mate, or a different account.
 const {stdout}=await run('/bin/bash',[join(env.KA_HOME,'workshop/ops/yaml-parse.sh'),join(env.KA_CONFIG_DIR,'workshop.yaml')],
   {env,timeout:10000,maxBuffer:1024*1024})
 const rows=stdout.split('\n').map(line=>line.split('\t')).filter(([tag,name])=>tag==='mate'&&name===mate)
 if(rows.length!==1||!isAbsolute(rows[0][2]||''))return null
 const cwd=await realpath(rows[0][2])
 if(!(await lstat(cwd)).isDirectory())return null
 return {cwd}
}

async function wellness({ka,cwd,serviceHome}){
 const file=join(ka,'kb/skills/coros-health/scripts/coros-health.mjs')
 // Do not let libraries resolve a missing HOME to the operator's login home.
 const temp=serviceHome?null:await mkdtemp(join(tmpdir(),'brief-service-'))
 try{
  const {stdout}=await run(process.execPath,[file,'wellness-sync','--workspace',cwd],{
   cwd,timeout:180000,maxBuffer:1024*1024,killSignal:'SIGKILL',
   env:{HOME:serviceHome||temp,PATH:dirname(process.execPath)+':/usr/local/bin:/usr/bin:/bin',
     KA_HOME:ka,COROS_MCP_CACHE_ROOT:join(ka,'config/coros-mcp'),LANG:'C.UTF-8'},
  })
  return stdout
 }finally{if(temp)await rm(temp,{recursive:true,force:true})}
}

export async function refresh(runtime,mate,env,invoke=wellness){
 if(!valid(mate,env))return 'unavailable'
 try{
  const access=await context(runtime,mate,env)
  if(!access)return 'unavailable'
  const result=JSON.parse(await invoke({ka:env.KA_HOME,...access}))
  return ['ok','partial','failed'].includes(result?.remote?.status)?result.remote.status:'failed'
 }catch(error){return error.code==='ENOENT'?'unavailable':'failed'}
}

export async function prepare(runtime,mate,env){
 if(!valid(mate,env)||!['codex','antigravity'].includes(runtime))throw Error('invalid_route')
 const state=await refresh(runtime,mate,env)
 if(runtime==='antigravity'){
  const marker=join(env.KA_CONFIG_DIR,'antigravity-tools',mate+'.local-cron')
  const local=await lstat(marker).catch(error=>{if(error.code!=='ENOENT')throw error})
  if(local){
   const {submitLocalBrief}=await import('../../../workshop/ops/runtimes/antigravity/local-cron.mjs')
   // No credentials or footer cross this socket. The trusted handler uses
   // the same localStatus + scheduledInput once; never fall back on failure.
   await submitLocalBrief(env.KA_STATE_DIR,mate,state)
   return 'local-delivered'
  }
 }
 return scheduledInput(state,await localStatus(env.KA_HOME,env.KA_CONFIG_DIR))
}

if(process.argv[1]&&import.meta.url===pathToFileURL(await realpath(process.argv[1]).catch(()=>process.argv[1])).href){
 try{process.stdout.write(await prepare(process.argv[2],process.argv[3],process.env)+'\n')}
 catch{process.stderr.write('Scheduled workflow failed; not resubmitted\n');process.exitCode=1}
}
