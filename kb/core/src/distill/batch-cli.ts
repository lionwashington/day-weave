import { dirname, join, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../config.js'
import { pendingDistill } from '../capture/distill-plan.js'
import { atomicUpdateText } from '../capture/atomic-update.js'
import { partition, prepareJob, TopicIndex, type Context, type Job } from './batch.js'
import { codexExtractor, validate } from './extract.js'
import { Writer } from './writer.js'

export type Limits = { size:number; bytes:number; parallel:number }
type Extract = (jobs:Job[],context:Context)=>Promise<unknown>
export type Progress = { total:number; acknowledged:number; batches:number; parallel:number; reviews:number }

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
  const progress={total, acknowledged:total-pending.length, batches:0, parallel, reviews:0}
  report(progress)
  // A wave only reads the last committed generation. No model owns a file
  // handle. Validate every output before the single writer starts a wave.
  for (let i=0;i<batches.length;i+=parallel) {
    index.refresh()
    const wave=await Promise.allSettled(batches.slice(i,i+parallel).map(async batch=>{
      const fresh=batch.filter(j=>!writer.staged(j))
      const context=index.relevant(fresh)
      const answers=fresh.length?validate(await extract(fresh,context),fresh,context):[]
      let n=0
      return batch.map(job=>({job,notes:writer.staged(job) ?? answers[n++]}))
    }))
    if (wave.some(x=>x.status==='rejected')) throw Error('extraction failed')
    for (const item of wave) {
      if (item.status!=='fulfilled') throw Error('invalid wave')
      writer.commit(item.value)
      progress.acknowledged+=item.value.length
      progress.reviews+=item.value.filter(r=>r.notes.some(n=>n.kind==='review')).length
      progress.batches++
      report(progress)
    }
  }
  if (!pendingDistill(plan).complete) throw Error('incomplete plan')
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
  const result=await drain(join(dir,'plan.json'),root,limits,
    (jobs,context)=>(run??=codexExtractor(dir))(jobs,context), progress=>{
      atomicUpdateText(status,old=>{
        if (!old) throw Error('status missing')
        const data=JSON.parse(old)
        if (data.status!=='running'||Number(data.pid)!==process.ppid) throw Error('lost worker')
        return JSON.stringify({...data,progress},null,2)+'\n'
      })
      console.error('[distill-worker] verified batches=%d records=%d/%d reviews=%d',
        progress.batches,progress.acknowledged,progress.total,progress.reviews)
    })
  console.log(result.batches)
}
if(process.argv[1] && realpathSync(resolve(process.argv[1]))===fileURLToPath(import.meta.url)){
  main(process.argv.slice(2)).catch(()=>{
    console.error('[distill-worker] batch extraction, validation or publication failed; inspect counts before retry')
    process.exitCode=1
  })
}
