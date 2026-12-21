// A tools-only MCP name or session ID is not proof of a Workshop process.
import {AsyncLocalStorage} from 'node:async_hooks'
import {execFile,spawn} from 'node:child_process'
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
// Verify the accepted socket itself, never a request-supplied PID, mate name
// or a shared installation key. Pass only that descriptor to the short-lived
// helper. No peer-provided data is read and no shell command is evaluated.
const peerCheck = `
import os, socket, struct, subprocess, sys
s = socket.socket(fileno=3)
if s.family != socket.AF_UNIX: sys.exit(1)
uid = os.getuid()
pane = int(sys.argv[1])
if sys.platform == "linux":
    pid, peer, _ = struct.unpack("iII", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if peer != uid: sys.exit(1)
elif sys.platform == "darwin":
    import ctypes as c
    peer, group = c.c_uint(), c.c_uint()
    if c.CDLL(None).getpeereid(3, c.byref(peer), c.byref(group)) or peer.value != uid: sys.exit(1)
    pid = s.getsockopt(0, 2)  # SOL_LOCAL, LOCAL_PEERPID (Darwin sys/un.h)
else: sys.exit(1)
for _ in range(40):
    if pid <= 1: break
    if sys.platform == "linux":
        with open("/proc/%d/status" % pid) as f:
            fields = dict(row.split(":",1) for row in f if ":" in row)
        owner, parent = int(fields["Uid"].split()[1]), int(fields["PPid"])
    else:
        owner, parent = map(int, subprocess.check_output(
            ["/bin/ps","-o","uid=,ppid=","-p",str(pid)],timeout=0.4).split())
    if owner != uid: break
    if pid == pane: sys.exit(0)
    pid = parent
sys.exit(1)
`
async function unixPeer(s:Socket,pane:number):Promise<boolean>{
  return new Promise(resolve=>{
    const child=spawn(process.env.KA_NATIVE_PYTHON||'python3',['-IB','-c',peerCheck,String(pane)],{
      stdio:['ignore','ignore','ignore',s],timeout:1500,killSignal:'SIGKILL',
    })
    child.once('error',()=>resolve(false))
    child.once('exit',code=>resolve(code===0&&!s.destroyed))
  })
}
export async function localMatePeer(name:string):Promise<boolean>{
  const s=mateRequest.getStore()
  if(!s||s.destroyed||!/^[a-z0-9_-]{1,64}$/.test(name))return false
  const opt={timeout:1200,maxBuffer:64*1024,encoding:'utf8' as const}
  if(s.localPort===undefined && s.remotePort===undefined){
    try {
      const {stdout}=await run('tmux',['list-panes','-a','-F','#{@ka_channel} #{pane_pid}'],opt)
      const matches=stdout.split('\n').filter(row=>row.startsWith(name+' '))
      const pid=Number(matches[0]?.split(' ')[1])
      if(matches.length!==1||!Number.isSafeInteger(pid)||pid<=1||s.destroyed)return false
      return await unixPeer(s,pid)
    }catch{return false}
  }
  if(process.platform!=='linux'||
     ![s.localAddress,s.remoteAddress].every(ip=>ip==='127.0.0.1'||ip==='::ffff:127.0.0.1')||
     !s.remotePort||!s.localPort)return false
  try{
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
