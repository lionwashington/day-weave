import {createHash} from 'node:crypto'
import {request} from 'node:http'
import {realpathSync,readFileSync,statSync,lstatSync} from 'node:fs'
import {join,basename} from 'node:path'

export async function latest(get=fetch) {
  const arch = {x64:'amd64',arm64:'arm64'}[process.arch]
  if (!arch || !['linux','darwin'].includes(process.platform)) throw Error('unsupported_platform')
  const musl = process.platform==='linux' && !process.report.getReport().header.glibcVersionRuntime
  const platform = process.platform+'_'+arch+(musl?'_musl':'')
  // Platform manifest used by Google's installer. Never execute the installer
  // script, or fetch the URL carried by a receipt or a manifest.
  const url='https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/'+platform+'.json'
  const res=await get(url,{redirect:'error',signal:AbortSignal.timeout(15000)})
  if (!res.ok) throw Error('check_failed')
  const data=await res.json()
  if (!/^[0-9a-f]{128}$/i.test(data.sha512)) throw Error('invalid_manifest')
  return data.version
}

function call(socketPath, generation, reload=false) {
  return new Promise((resolve,reject)=>{
    const req=request({socketPath,path:reload?'/reload-peer':'/status',method:reload?'POST':'GET',
      headers:{'x-workshop-generation':generation||''}},res=>{
      let data=''
      res.on('error',reject)
      res.on('data',b=>{data+=b;if(data.length>16384)req.destroy(Error('invalid_host_status'))})
      res.on('end',()=>{
        try {
          if (res.statusCode!==200) throw Error('peer_refused')
          resolve(JSON.parse(data))
        } catch {reject(Error('peer_refused'))}
      })
    })
    req.setTimeout(reload?100000:3000,()=>req.destroy(Error('peer_timeout')))
    req.on('error',reject)
    req.end()
  })
}

export function adapter({env,run,launch}) {
  const socket=p=>join(env.KA_STATE_DIR,'antigravity',p.channel+'.sock')
  const base=join(env.KA_CONFIG_DIR,'antigravity-launch')
  const shared=join(base,'.default/peer')
  const hash=path=>createHash('sha256').update(path).digest('hex')
  function wrapper(file) {
    const template=join(env.KA_RUNTIMES_DIR,'antigravity/bin/profile-peer.sh')
    const stat=lstatSync(file)
    return stat.isFile() && stat.size===statSync(template).size && readFileSync(file).equals(readFileSync(template))
  }
  function matchesLauncher(p,s) {
    if (s.launcherId===hash(p.peer)) return true
    // profile_mounts replaces the shipped wrapper inside the Linux inbox
    // namespace. The profile must still belong to this exact mate.
    const own=join(base,p.channel)
    return s.scoped===true && p.peer===join(own,'peer') &&
      s.profileId===hash(join(own,'profile')) && wrapper(p.peer) &&
      s.launcherId===hash(join(realpathSync(base),'.default/peer'))
  }
  function installation(peer) {
    let file=realpathSync(peer)
    // A settings-isolation wrapper only accepts 'acp'. Resolve the shared CLI
    // only for the shipped wrapper, never try an update on a private script.
    if (wrapper(file)) file=realpathSync(shared)
    if (!['agy','antigravity'].includes(basename(file))) throw Error('unsupported_launcher')
    return file
  }
  async function status(p,allowMissingPeer=false) {
    const s=await call(socket(p))
    if (s.name!==p.channel || !s.generation || (!allowMissingPeer && (!s.peerInstance || !s.peerVersion)) ||
        !matchesLauncher(p,s) || !s.id || s.cwd!==realpathSync(p.cwd)) throw Error('host_not_identified')
    return s
  }
  return {
    nextRuntime:'antigravity',
    async discover(p) {
      const s=await status(p)
      if (!s.alive || s.busy || s.frozen || s.recovering || s.verificationPending) return {deferred:true}
      return {installation:installation(p.peer),version:s.peerVersion,generation:s.generation,
        peerInstance:s.peerInstance,hostPid:s.pid,model:s.model,nativeId:s.id}
    },
    version(p) {
      if (installation(p.peer)!==p.installation) throw Error('launcher_changed')
      const match=/^(?:Antigravity(?: CLI)?|agy)?(?:\s+version)?\s*v?(\d+\.\d+\.\d+)(?:\s+\([^\r\n]*\))?$/i.exec(run(p.installation,['--version']))
      if (!match) throw Error('invalid_version')
      return match[1]
    },
    install(p,started) {
      if (installation(p.peer)!==p.installation) throw Error('launcher_changed')
      return launch(p.installation,started)
    },

    async inspect(p,live) {
      const s=await status(p)
      if (p.peer!==live.peer || p.pid!==live.pid || p.generation!==s.generation || p.hostPid!==s.pid ||
          s.id!==p.nativeId || s.id!==p.threadId || p.model!==s.model ||
          !s.alive || s.recovering || s.verificationPending) throw Error('identity_changed')
      return {version:s.peerVersion,peerInstance:s.peerInstance,frozen:s.frozen,busy:s.busy}
    },
    async reload(p) {
      const s=await status(p)
      if (!s.frozen || s.busy || s.peerInstance!==p.peerInstance || s.generation!==p.generation)
        throw Error('peer_not_frozen')
      await call(socket(p),p.generation,true)
    },
    async reconcile(p,live,target) {
      const s=await status(p,true)
      if (s.alive) return
      // An interrupted ACP swap may leave the *same* frozen host without a
      // child. Only explicit recovery may retry that bind, never a timer.
      if (!s.frozen || s.busy || !s.recovering || s.verificationPending ||
          p.id!==live.id || p.pid!==live.pid || p.peer!==live.peer ||
          s.generation!==p.generation || s.pid!==p.hostPid || s.id!==p.threadId ||
          s.model!==p.model || ![target,p.version].includes(this.version(p))) throw Error('unsafe_recovery')
      await call(socket(p),s.generation,true)
    },
    verify(p,target,live,recovery) {
      if (!recovery && (!live.frozen || live.busy || live.peerInstance===p.peerInstance)) throw Error('old_peer')
    },
  }
}
