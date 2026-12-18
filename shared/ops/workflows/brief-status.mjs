// One bounded read. Never forward stderr, arbitrary CLI output, or job text.
import {execFile} from 'node:child_process'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {promisify} from 'node:util'
import {validStatus,unavailableStatus} from './daily-brief.mjs'

export async function localStatus(root,config=join(root,'config')){
  try{
    const profile=await readFile(join(config,'native-services'),'utf8')
    if(!/^(systemd|launchd):v2$/.test(profile.trim())) return ''
    return briefStatus(root)
  }catch(error){return error.code==='ENOENT'?'':unavailableStatus}
}

export async function briefStatus(root) {
  try {
    const {stdout} = await promisify(execFile)(join(root, 'shared/bin/ka'), ['cron', 'report', '--json'],
      {timeout: 35000, maxBuffer: 32768, killSignal: 'SIGKILL'})
    const {brief} = JSON.parse(stdout)
    if (validStatus(brief)) return brief
  } catch { /* no replay or raw diagnostic in the prompt */ }
  return unavailableStatus
}
