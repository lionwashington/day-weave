import {readFileSync,realpathSync} from 'node:fs'
import {join} from 'node:path'

export async function latest(get=fetch) {
  const res = await get('https://api.github.com/repos/openai/codex/releases/latest', {
    redirect:'error', signal:AbortSignal.timeout(15000),
    headers:{accept:'application/vnd.github+json', 'user-agent':'ka-workshop'},
  })
  if (!res.ok) throw Error('check_failed')
  const data = await res.json()
  if (data.draft !== false || data.prerelease !== false || !data.tag_name?.startsWith('rust-v'))
    throw Error('unstable_release')
  return data.tag_name.slice(6)
}

export function adapter({env,run,launch,binary}) {
  const root=join(env.KA_STATE_DIR,'codex-app-servers')
  const text=path=>readFileSync(path,'utf8').trim()
  return {
    discover(p) {
      if (p.state!=='running') return {deferred:true}
      if (!binary) throw Error('codex_not_found')
      return {installation:binary,version:p.pinned}
    },
    version() {
      const match=/^codex-cli (\d+\.\d+\.\d+)$/.exec(run(binary,['--version']))
      if (!match) throw Error('invalid_version')
      return match[1]
    },
    async inspect(p,live) {
      if (p.installation!==binary || text(join(root,p.channel+'.instance.lock','pid'))!==live.pid ||
          text(join(root,p.channel+'.thread'))!==p.threadId) throw Error('identity_changed')
      return {version:live.pinned}
    },
    install(p,started) {
      if (!/\/packages\/standalone\/releases\/[^/]+\/bin\/codex$/.test(realpathSync(binary)))
        throw Error('standalone_required')
      return launch(binary,started,{CODEX_NON_INTERACTIVE:'1'})
    },
    reload(p) {
      run('/bin/bash',[join(env.KA_RUNTIMES_DIR,'codex/post-launch.sh'),p.id,p.name,p.threadId,p.pid],30000)
    },
    wait(p,target) {
      try {
        run(join(env.KA_WORKSHOP_DIR,'wait-ready.sh'),['--target',p.id,'--stable','1','--timeout','60',
          '--app-server-name',p.name,'--expected-version',target],75000)
      } catch (error) {
        if (error.status===1 || error.code==='ETIMEDOUT') throw Error('readiness_timeout')
        if (error.status===4) throw Error('update_prompt')
        throw Error('readiness_failed')
      }
    },
    verify(p,target,live,recovery) {
      if (!recovery && live.pid===p.pid) throw Error('old_process')
    },
  }
}
