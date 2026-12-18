// Resolve the protected binding and capability for a fixed scheduled read.
// This only authorizes the workflow's own read, never an agent-supplied command.
import {lstat,readFile,realpath} from 'node:fs/promises'
import {join,isAbsolute} from 'node:path'
import {loadPolicy} from './tool-gateway.mjs'

export async function scheduledAccess(mate,env,skill,operation){
 const base=join(env.KA_STATE_DIR,'antigravity'),file=join(base,mate+'.antigravity.json')
 const dir=await lstat(base),st=await lstat(file)
 if(!dir.isDirectory()||!st.isFile()||[dir,st].some(s=>s.uid!==process.getuid()||(s.mode&0o077))||st.size>16384)return null
 const bound=JSON.parse(await readFile(file,'utf8'))
 if(bound.mate!==mate||bound.runtime!=='antigravity'||!isAbsolute(bound.cwd))return null
 const cwd=await realpath(bound.cwd),policy=await loadPolicy(env.KA_CONFIG_DIR,mate,cwd)
 if(!policy?.skills.includes(skill)||!policy.daily.includes(operation))return null
 return {cwd,serviceHome:policy.serviceHome}
}
