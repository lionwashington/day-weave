// Private, bounded install history. An install receipt is not a health check,
// proof of a running PID, or a claim that unselected components were updated.
import {execFileSync} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {lstatSync, readFileSync, realpathSync, renameSync, writeFileSync} from 'node:fs'
import {join, isAbsolute} from 'node:path'

const [, ,action,root,repo,sha,scope,skill]=process.argv
const path=join(root,'state','production-source.json')
const hash=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
function history() {
  const st=lstatSync(path,{throwIfNoEntry:false})
  if(!st)return []
  if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)||st.size>1024*1024)throw Error()
  const {version,installs}=JSON.parse(readFileSync(path,'utf8'))
  if(version!==1||!Array.isArray(installs)||!installs.length)throw Error()
  return installs
}

function record() {
  if(!hash.test(sha)||!scope||!isAbsolute(repo))throw Error()
  const previous=history()
  const entry={sha,repo:realpathSync(repo),scope,at:new Date().toISOString()}
  if(skill)entry.skill=skill
  // Check stable entrypoints of this candidate across separate --only runs.
  const files=new Set()
  if(scope==='ka'||scope==='all') {
    files.add('shared/cli/dist/ka.mjs')
    files.add('shared/ops/doctor.sh')
    files.add('shared/ops/production-source.mjs')
  }
  for(const kind of ['telegram','lark','whatsapp']){
    if(['all','daemon',kind+'-daemon'].includes(scope))files.add('channels/'+kind+'-daemon/current/daemon.mjs')
  }
  if(scope==='kb-mcp')files.add('kb/mcp/kb/current/dist/daemon.mjs')
  if(skill&&/^[a-zA-Z0-9._-]+$/.test(skill)&&skill!=='.'&&skill!=='..')files.add('kb/skills/'+skill+'/SKILL.md')
  // Never re-baseline an unchanged entrypoint silently during a targeted install.
  entry.checksums=previous[0]?.sha===sha?{...previous[0].checksums}:{}
  for(const f of files)entry.checksums[f]=digest(f)
  const tmp=path+'.'+randomUUID()
  writeFileSync(tmp,JSON.stringify({version:1,installs:[entry,...previous.slice(0,29)]})+'\n',{mode:0o600,flag:'wx'})
  renameSync(tmp,path)
}

function digest(f) {
  if(!/^(?:shared\/(?:cli\/dist\/ka\.mjs|ops\/(?:doctor\.sh|production-source\.mjs))|channels\/(?:telegram|lark|whatsapp)-daemon\/current\/daemon\.mjs|kb\/mcp\/kb\/current\/dist\/daemon\.mjs|kb\/skills\/[\w.-]+\/SKILL\.md)$/.test(f)||f.includes('/../'))throw Error()
  return createHash('sha256').update(readFileSync(join(root,f))).digest('hex')
}

function check() {
  const [item]=history()
  if(!item)return 'no managed installation receipt'
  if(!hash.test(item.sha)||!isAbsolute(item.repo))throw Error()
  for(const [file,value] of Object.entries(item.checksums)) {
    if(digest(file)!==value)return 'installed entrypoint differs from its receipt'
  }
  const git=(...args)=>execFileSync('git',['-C',item.repo,...args],{
    env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',
      GIT_SSH_COMMAND:'ssh -oBatchMode=yes -oConnectTimeout=5 -oStrictHostKeyChecking=yes'},
    timeout:10000,killSignal:'SIGKILL',encoding:'utf8',maxBuffer:4096,stdio:['ignore','pipe','ignore'],
  }).trim()
  let local,remote
  try{local=git('rev-parse','--verify','refs/heads/main')}catch{return 'local main unavailable'}
  if(!hash.test(local))throw Error()
  const short=item.sha.slice(0,12)
  if(local!==item.sha)return 'installed '+short+' differs from local main '+local.slice(0,12)
  try{remote=git('ls-remote','--exit-code','origin','refs/heads/main').split('\t')[0]}
  catch{return 'installed/local '+short+'; remote main unavailable (publication unverified)'}
  if(!hash.test(remote))throw Error()
  if(remote!==item.sha){
    let state='remote differs'
    try{git('merge-base','--is-ancestor',remote,local);state='publication pending'}catch{}
    return 'installed/local '+short+'; remote '+remote.slice(0,12)+' ('+state+')'
  }
  console.log('installed source = local main = remote main '+short)
}

try{
  if(action==='record')record()
  else if(action==='check'){
    const issue=check()
    if(issue){console.log(issue);process.exitCode=1}
  }else throw Error()
}catch{
  console.log('cannot verify production source or private receipt')
  process.exitCode=1
}
