import {execFile} from 'node:child_process'
import {promisify} from 'node:util'

const run=promisify(execFile)
const valid=name=>typeof name==='string'&&name!=='all'&&/^[a-z0-9_-]{1,64}$/.test(name)

// Channel has already authenticated the sender process. A tmux server can
// host several Workshops, so also require unique, live panes in one session.
async function route(mate,caller){
  const pane=process.env.TMUX_PANE
  if(!/^%\d+$/.test(pane??''))return null
  try{
    const {stdout}=await run('tmux',['list-panes','-a','-F',
      '#{session_id} #{pane_id} #{pane_pid} #{pane_dead} #{@ka_channel}'],
      {timeout:1200,maxBuffer:64*1024,encoding:'utf8'})
    const rows=stdout.split('\n').map(line=>line.split(' '))
    const unique=name=>{
      const matches=rows.filter(row=>row[4]===name)
      if(matches.length!==1)return null
      const [session,id,pid,dead]=matches[0]
      return /^\$\d+$/.test(session)&&/^%\d+$/.test(id)&&/^\d+$/.test(pid)&&dead==='0'?matches[0]:null
    }
    const self=unique(mate),sender=unique(caller)
    if(!self||!sender||self[1]!==pane||sender[1]===pane||self[0]!==sender[0])return null
    return JSON.stringify([self,sender])
  }catch{return null}
}

// Per-turn return address, never derived from model text. Consume before the
// upstream side effect: a disconnect or ambiguous result must not replay it.
export async function peerReplyGrant({policy,mate,caller}){
  if(policy?.permissions!=='codex'||!valid(mate)||!valid(caller)||caller===mate)return null
  const rules=policy.peerReplies
  if(rules!=='workshop'&&(!Object.hasOwn(rules??{},mate)||!rules[mate].includes(caller)))return null
  const binding=await route(mate,caller)
  if(!binding)return null
  let spent=false
  return {target:caller,async claim(tool,args){
    if(tool!=='send_to_channel'||args?.target!==caller)return null
    if(typeof args.text!=='string'||!args.text.trim()||args.text.length>3000||
       /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(args.text)||
       Object.keys(args).some(k=>!['target','text'].includes(k)))return 'invalid'
    if(spent)return 'already_attempted'
    spent=true
    // Re-check after long-running tasks. A replacement pane with the same
    // name is not automatically entitled to the old caller's report.
    return await route(mate,caller)===binding?true:'disconnected'
  }}
}
