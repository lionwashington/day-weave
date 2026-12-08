// A cache path readable by the Unix account can still be outside an agent's
// terminal policy. Only use a registered cwd/mate and transport-owned cache.
import {execFile} from 'node:child_process'
import {constants as F} from 'node:fs'
import {chmod,copyFile,link,lstat,mkdir,mkdtemp,open,realpath,rename,unlink,writeFile} from 'node:fs/promises'
import {basename,dirname,join,relative,resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {pipeline} from 'node:stream/promises'
import {promisify} from 'node:util'
import type {RuntimeAttachment} from './targets.ts'

const run=promisify(execFile), folder='.telegram-attachments', rules='*\n'
const bad=():never=>{throw Error('Cannot safely stage original in target workspace; no cache path delivered')}
async function privateDir(path:string){
  try{await mkdir(path,{mode:0o700})}catch(e:any){if(e.code!=='EEXIST')throw e}
  const st=await lstat(path)
  if(!st.isDirectory()||st.uid!==process.getuid?.()||(st.mode&0o077)||await realpath(path)!==path)bad()
  try{await lstat(join(path,'.git'));bad()}catch(e:any){if(e.code!=='ENOENT')throw e}
}
async function ignoreAll(root:string){
  const guard=join(root,'.gitignore')
  try{await lstat(guard)}catch(e:any){
    if(e.code!=='ENOENT')throw e
    const tmp=join(root,'.guard-'+randomUUID())
    await writeFile(tmp,rules,{mode:0o600,flag:'wx'})
    try{await link(tmp,guard)}catch(err:any){if(err.code!=='EEXIST')throw err}finally{await unlink(tmp)}
  }
  const f=await open(guard,F.O_RDONLY|F.O_NOFOLLOW|F.O_NONBLOCK)
  try{const s=await f.stat();if(!s.isFile()||s.uid!==process.getuid?.()||s.nlink!==1||s.size!==rules.length||
    (s.mode&0o022)||await f.readFile('utf8')!==rules)bad()}finally{await f.close()}
}
function git(cwd:string,...args:string[]){
  return run('git',['--no-optional-locks','-c','core.fsmonitor=false','-C',cwd,...args],{env:{PATH:process.env.PATH,HOME:process.env.HOME,LC_ALL:'C'},timeout:5000})
}
async function insideGit(cwd:string){
  try{if((await git(cwd,'rev-parse','--is-inside-work-tree')).stdout.trim()!=='true')bad();return true}
  catch(e:any){if(e.code===128&&e.stderr?.startsWith('fatal: not a git repository'))return false;throw e}
}
async function stage(cache:string,cwd:string,mate:string,files:RuntimeAttachment[]):Promise<RuntimeAttachment[]>{
  if(!files.length)return []
  if(!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(mate))bad()
  const work=await realpath(cwd),src=await realpath(cache),root=join(work,folder),inGit=await insideGit(work)
  if(inGit&&(await git(work,'ls-files','--',folder)).stdout)bad() // ignore rules never protect tracked entries
  await privateDir(root);await ignoreAll(root)
  const perMate=join(root,mate);await privateDir(perMate)
  const batch=await mkdtemp(join(perMate,'in-'))
  const out:RuntimeAttachment[]=[]
  const dir=await open(batch,F.O_RDONLY|F.O_DIRECTORY|F.O_NOFOLLOW)
  try{
  const anchor=process.platform==='linux'?'/proc/self/fd/'+dir.fd:batch
  if(await realpath(anchor)!==batch)bad()
  for(const file of files){
    const name=basename(file.path),dest=join(batch,name)
    if(dirname(resolve(file.path))!==src||name.startsWith('.')||/[\x00-\x1f\x7f]/.test(name))bad()
    if(inGit)await git(work,'check-ignore','-q','--',relative(work,dest))
    const input=await open(file.path,F.O_RDONLY|F.O_NOFOLLOW|F.O_NONBLOCK)
    const tmp=join(anchor,'.partial-'+randomUUID())
    try{
      const s=await input.stat()
      if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid?.())bad()
      // Never link the cache inode into a writable workspace. On Linux copy
      // from the opened fd (kernel copy/reflink); no prompt or log sees bytes.
      if(process.platform==='linux'){
        const pinned='/proc/self/fd/'+input.fd
        if(await realpath(pinned)!==join(src,name))bad()
        await copyFile(pinned,tmp,F.COPYFILE_EXCL|F.COPYFILE_FICLONE)
        await chmod(tmp,0o600)
      }else{
        const output=await open(tmp,'wx',0o600)
        try{await pipeline(input.createReadStream(),output.createWriteStream())}finally{await output.close()}
      }
      if((await lstat(tmp)).size!==s.size||await realpath(anchor)!==batch)bad()
      await rename(tmp,join(anchor,name))
      out.push({...file,path:dest})
    }finally{await input.close();await unlink(tmp).catch(e=>{if(e.code!=='ENOENT')throw e})}
  }
  return out
  }finally{await dir.close()}
}
export async function stageTelegramOriginals(cache:string,cwd:string,mate:string,files:RuntimeAttachment[]){
  try{return await stage(cache,cwd,mate,files)}catch{throw Error('无法安全地将原件复制到目标工作区，未投递缓存路径。')}
}
