import { checkRows, type Rejection } from './extract.js'
import type { Context, Job } from './batch.js'
import type { Row } from './writer.js'

export type Extract = (jobs:Job[],context:Context)=>Promise<unknown>
export type Issue = Rejection|'executor'|'transport'|'protocol'|'tool'|'publish'
export type Lane = {
  batch:number; size:number; accepted:number; calls:number; since:number
  phase:'extracting'|'retrying'|'ready'|'partial'|'failed'|'writing'|'written'
  issue?:Issue
}

// Bounded per lane, not per record. Split only rejected output; transport
// retries already belong to the executor. Never replay a valid sibling.
export async function isolate(jobs:Job[], context:Context, extract:Extract, lane:Lane,
  save:(rows:Row[])=>void, notify:()=>void) {
  const queue=jobs.length?[jobs]:[]
  let fatal=false
  while(queue.length && lane.calls<7) {
    const group=queue.shift()!
    lane.phase=lane.calls++?'retrying':'extracting'
    lane.since=Date.now()
    notify()
    let reply:unknown
    try { reply=await extract(group,context) }
    catch(err) {
      const reason=err instanceof Error ? err.message : ''
      if (reason!=='malformed response') {
        lane.issue=reason==='transient'?'transport':reason==='unexpected tool'?'tool':'executor'
        fatal=true
        break
      }
      // Malformed final JSON with clean transport: retry smaller inputs.
      reply=undefined
    }
    const checked=checkRows(reply,group,context)
    const retry:Job[]=[], accepted:Row[]=[]
    for (const [i,row] of checked.entries()) {
      if ('issue' in row) {
        lane.issue=row.issue
        retry.push(group[i])
      } else accepted.push({job:group[i],notes:row.notes})
    }
    if (accepted.length) {
      save(accepted)
      lane.accepted+=accepted.length
    }
    if (!retry.length) continue
    if (retry.length<group.length || (group.length===1 && lane.calls===1)) queue.push(retry)
    else if (retry.length>1) {
      const mid=Math.ceil(retry.length/2)
      queue.push(retry.slice(0,mid),retry.slice(mid))
    }
  }
  lane.phase=fatal?'failed':lane.accepted===lane.size?'ready':'partial'
  notify()
  return {fatal}
}
