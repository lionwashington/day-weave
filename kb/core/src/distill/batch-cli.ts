import { dirname, join, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../config.js'
import { pendingDistill } from '../capture/distill-plan.js'
import { atomicUpdateText } from '../capture/atomic-update.js'
import { partition, prepareJob, TopicIndex } from './batch.js'
import { codexExtractor } from './extract.js'
import { isolate, type Extract, type Lane } from './isolate.js'
import { Writer } from './writer.js'

export type Limits = { size:number; bytes:number; parallel:number }
export type Progress = { total:number; acknowledged:number; batches:number; parallel:number; reviews:number
  retries:number; isolated:number; lanes:Lane[] }

export async function drain(plan:string, root:string, limits:Limits, extract:Extract,
  report:(progress: Progress)=>void) {
  const {size,bytes,parallel}=limits
  if (![size,bytes,parallel].every(Number.isInteger) || size<1 || size>64 ||
      bytes<4096 || bytes>196608 || parallel<1 || parallel>3) throw Error('batch limits')
  const { pending, total } = pendingDistill(plan)
  const writer=new Writer(root,dirname(dirname(plan)))
  const index=new TopicIndex(root)
  const jobs=pending.map(job=>prepareJob(job,root)).sort((a,b)=>a.at-b.at)
  const batches=partition(jobs,size,bytes)
  const progress:Progress={total, acknowledged:total-pending.length, batches:0, parallel, reviews:0,
    retries:0, isolated:0, lanes:[]}
  const notify=()=>report(structuredClone(progress))
  notify()
  for (let i=0;i<batches.length;i+=parallel) {
    index.refresh()
    const group=batches.slice(i,i+parallel)
    progress.lanes=group.map((batch,n)=>({
      batch:i+n+1, size:batch.length, calls:0, accepted:0, since:Date.now(), phase:'extracting'
    }))
    const wave=await Promise.allSettled(group.map(async (batch,n)=>{
      const lane=progress.lanes[n]
      const fresh=batch.filter(j=>!writer.staged(j))
      lane.accepted=batch.length-fresh.length
      let reported=0
      return isolate(fresh,index.relevant(fresh),extract,lane,rows=>writer.remember(rows),()=>{
        if (lane.calls>reported) {
          reported=lane.calls
          if (reported>1) progress.retries++
        }
        notify()
      })
    }))
    // A checkpoint/status failure is a storage fault, not a bad record.
    if (wave.some(item=>item.status==='rejected')) throw Error('checkpoint failed')
    for (const [n,batch] of group.entries()) {
      const lane=progress.lanes[n]
      const rows=batch.flatMap(job=>{
        const notes=writer.staged(job)
        if (notes) return [{job,notes}]
        progress.isolated++
        return []
      })
      if (!rows.length) { notify(); continue }
      const phase=lane.phase
      lane.phase='writing'
      notify()
      try { writer.commit(rows) }
      catch (err) {
        lane.phase='failed'
        lane.issue='publish'
        notify()
        throw err
      }
      progress.acknowledged+=rows.length
      progress.reviews+=rows.filter(r=>r.notes.some(n=>n.kind==='review')).length
      progress.batches++
      lane.phase=phase==='ready'?'written':phase
      notify()
    }
    // Don't spend a whole backlog on a broken peer. Healthy siblings have
    // already been published. Failed snapshots remain unacknowledged.
    if (wave.some(item=>item.status==='fulfilled' && item.value.fatal))
      throw Error('executor stopped')
    if (progress.lanes.every(l=>l.calls>0 && l.accepted===0) &&
        progress.lanes.reduce((n,l)=>n+l.size,0)>=parallel*2)
      throw Error('no valid output')
  }
  if (progress.isolated || !pendingDistill(plan).complete) throw Error('incomplete plan')
  return progress
}

async function main([dir,root,status]:string[]) {
  const config=loadConfig(process.env.KA_CONFIG||undefined)
  if(realpathSync(root)!==realpathSync(config.knowledge_base_path) ||
      dirname(dir)!==dirname(status)) throw Error('worker scope')
  const cfg=config.distiller
  const limits={
    size:Number(process.env.KA_CODEX_DISTILL_BATCH_SIZE ?? cfg.batch_size ?? 48),
    bytes:Number(process.env.KA_CODEX_DISTILL_BATCH_BYTES ?? cfg.batch_bytes ?? 98304),
    parallel:Number(process.env.KA_CODEX_DISTILL_PARALLEL ?? cfg.parallelism ?? 2),
  }
  let run: Extract|undefined
  let previous=''
  const result=await drain(join(dir,'plan.json'),root,limits,
    (jobs,context,repair)=>(run??=codexExtractor(dir))(jobs,context,repair), progress=>{
      atomicUpdateText(status,old=>{
        if (!old) throw Error('status missing')
        const data=JSON.parse(old)
        if (data.status!=='running'||Number(data.pid)!==process.ppid) throw Error('lost worker')
        return JSON.stringify({...data,progress},null,2)+'\n'
      })
      const lanes=progress.lanes.map(l=>[l.batch,l.phase,l.accepted+'/'+l.size,l.calls,l.issue??'-'].join(':')).join(' ')
      if (lanes && lanes!==previous)
        console.error('[distill-worker] lanes %s retries=%d isolated=%d',lanes,progress.retries,progress.isolated)
      previous=lanes
      if (!lanes || progress.lanes.some(l=>l.phase==='written'||l.phase==='partial'))
        console.error('[distill-worker] verified batches=%d records=%d/%d reviews=%d',
          progress.batches,progress.acknowledged,progress.total,progress.reviews)
    })
  console.log(result.batches)
}
if(process.argv[1] && realpathSync(resolve(process.argv[1]))===fileURLToPath(import.meta.url)){
  main(process.argv.slice(2)).catch(err=>{
    const code=err instanceof Error && ['checkpoint failed','executor stopped','no valid output','incomplete plan',
      'stale snapshot','changed snapshot','snapshot conflict','unsafe snapshot','oversized turn','unsafe directory',
      'invalid write intent','topic removed','evidence changed','unsafe file','lost worker'].includes(err.message)
      ?err.message:'worker fault'
    console.error('[distill-worker] stopped: %s; inspect lane status and pending counts',code)
    process.exitCode=1
  })
}
