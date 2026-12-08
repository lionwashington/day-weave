// A tools-only MCP name or session ID is not proof of a Workshop process.
import {AsyncLocalStorage} from 'node:async_hooks'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {readFile} from 'node:fs/promises'
import type {IncomingMessage} from 'node:http'
import type {Socket} from 'node:net'

const mateRequest=new AsyncLocalStorage<Socket>()
export function scopeMateRequest(req:IncomingMessage,method:unknown,tool:unknown,next:()=>void){
  if(req.method!=='POST'||method!=='tools/call'||tool!=='send_to_channel'||req.headers.origin||
     Object.keys(req.headers).some(h=>h==='forwarded'||h.startsWith('x-forwarded-')))return next()
  return mateRequest.run(req.socket,next)
}
const run=promisify(execFile)
export async function localMatePeer(name:string):Promise<boolean>{
  const s=mateRequest.getStore()
  if(process.platform!=='linux'||!s||s.destroyed||!/^[a-z0-9_-]{1,64}$/.test(name)||
     ![s.localAddress,s.remoteAddress].every(ip=>ip==='127.0.0.1'||ip==='::ffff:127.0.0.1')||
     !s.remotePort||!s.localPort)return false
  try{
    const opt={timeout:1200,maxBuffer:64*1024,encoding:'utf8' as const}
    const [a,b]=await Promise.all([
      run('tmux',['list-panes','-a','-F','#{@ka_channel} #{pane_pid}'],opt),
      run('ss',['-Hntp4','state','established','( sport = :'+s.remotePort+' and dport = :'+s.localPort+' )'],opt)])
    const panes=a.stdout.trim().split('\n').filter(l=>l.startsWith(name+' '))
    if(panes.length!==1)return false
    const pane=Number(panes[0].split(' ')[1])
    const rows=b.stdout.trim().split('\n').filter(l=>l.includes('127.0.0.1:'+s.remotePort+' ')&&l.includes('127.0.0.1:'+s.localPort+' '))
    if(rows.length!==1||!(pane>1))return false
    const match=rows[0].match(/\bpid=(\d+),fd=(\d+)/)
    if(!match)return false
    let pid=Number(match[1])
    for(let depth=0;!s.destroyed&&pid>1&&depth<40;depth++){
      const info=await readFile('/proc/'+pid+'/status','utf8')
      if(Number(info.match(/^Uid:\s+\d+\s+(\d+)/m)?.[1])!==process.getuid?.())return false
      if(pid===pane)return true
      pid=Number(info.match(/^PPid:\s+(\d+)/m)?.[1])
    }
  }catch{/* Missing kernel visibility or an exited client: keep ordinary review. */}
  return false
}
