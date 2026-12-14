import { test, expect, afterEach } from 'vitest'
import { tmpdir } from 'node:os'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { planDistill, pendingDistill } from '../src/capture/distill-plan.js'
import { parseFrontmatter, serializeWithFrontmatter } from '../src/knowledge-store/markdown.js'
import { drain } from '../src/distill/batch-cli.js'
import { partition, prepareJob, TopicIndex } from '../src/distill/batch.js'
import { validate, type Note } from '../src/distill/extract.js'
import { Writer } from '../src/distill/writer.js'
const dirs:string[]=[]
afterEach(()=>{ for(const d of dirs.splice(0)) rmSync(d,{recursive:true,force:true}) })
function setup(count=2) {
  const root=mkdtempSync(join(tmpdir(),'mock-batch-'))
  dirs.push(root)
  const at=(file:string)=>join(root,file)
  for(const d of ['raw','topics','conversations','state'])mkdirSync(at(d))
  writeFileSync(at('topics/garden.md'),'# Garden\nAlready verified blue garden plan\n')
  writeFileSync(at('topics/misc.md'),'# unrelated\n海底隧道项目\n')
  for(let i=0;i<count;i++)writeFileSync(at('raw/'+i+'.md'),serializeWithFrontmatter({
    id:'fixture-'+i,source:'codex',distilled:false,timestamp:'2025-01-01T12:0'+(count-i)+':00Z',
    metadata:{codex_session_id:'x',rollout_end_offset:i+1},
  },'## User\n\nGarden trial '+i))
  const plan=planDistill(at('raw'),'x',100,at('state/plan'))
  return {root,at,plan:at('state/plan/plan.json'),jobs:plan.jobs.map(j=>prepareJob(j,root))}
}

const fact=(detail='Plant in spring'):Note=>({kind:'fact',topic:'garden',detail,anchor:'events',brief:'Trial'})
const response=(detail?:string)=>({rows:[{id:0,notes:[fact(detail)]}]})
const limits={parallel:2,size:1,bytes:4096}
const noop=()=>{}
const read=(file:string)=>readFileSync(file,'utf8')
test('partition includes bytes, not just count; no truncation',()=>{
  const {jobs}=setup(3)
  jobs[1].text='试'.repeat(2400)
  expect(partition(jobs,3,4096).map(x=>x.length)).toEqual([1,1,1])
  expect(partition(jobs,2,10000).map(x=>x.length)).toEqual([2,1])
  jobs[1].text='z'.repeat(300000)
  expect(()=>partition(jobs,64,65536)).toThrow(/oversized/)
})
test('ranked context excludes unrelated text and notices modified Chinese topics',()=>{
  const {jobs,at,root}=setup()
  const index=new TopicIndex(root)
  index.refresh()
  expect(index.relevant(jobs).map(x=>x.topic)).toEqual(['garden'])
  jobs[0].text='花园方案'
  expect(index.relevant([jobs[0]])).toHaveLength(0)
  appendFileSync(at('topics/misc.md'),'花园方案第一期\n')
  index.refresh()
  expect(index.relevant([jobs[0]])[0].topic).toBe('misc')
})
test('response must cover each source; no invented path, cheap skips or forged evidence',()=>{
  const {jobs}=setup(1)
  const doc=[{topic:'garden',excerpt:'Existing garden note'}]
  const attempt=(note:Note)=>validate({rows:[{id:0,notes:[note]}]},jobs,doc)
  for(const delta of [{topic:'../other'},{kind:'known'},{kind:'noise',topic:''},{detail:'one\n## injected'},{detail:''}])
    expect(()=>attempt({...fact(),...delta} as Note)).toThrow()
  expect(()=>validate({rows:[]},jobs,doc)).toThrow()
  expect(()=>validate({rows:[...response().rows,...response().rows]},jobs,doc)).toThrow()
  expect(attempt({...fact('Existing garden note'),kind:'known'})).toHaveLength(1)
})

test('out-of-order extractors, one ordered writer, shared topics, continuation remains pending',async()=>{
  const {at,plan,root}=setup()
  let active=0, peak=0
  const finished:string[]=[], counts:number[]=[]
  const res=await drain(plan,root,limits,async ([j])=>{
    peak=Math.max(peak,++active)
    if (j.file==='1.md') await new Promise(r=>setTimeout(r,50))
    else writeFileSync(at('raw/0.md'),read(at('raw/0.md')).trimEnd()+'\n\n## Assistant\n\nlater\n')
    finished.push(j.file);active--
    return response('Result '+j.file)
  },p=>counts.push(p.acknowledged))
  expect(peak).toBe(2)
  expect(finished).toEqual(['0.md','1.md'])
  expect(read(at('topics/garden.md'))).toMatch(/Result 1.md[\s\S]*Result 0.md/)
  expect([...new Set(counts)]).toEqual([0,1,2])
  expect(res.batches).toBe(2)
  expect(pendingDistill(plan).complete).toBe(true)
  expect(parseFrontmatter(read(at('raw/0.md'))).data.distilled).toBe(false)
  const next=planDistill(at('raw'),'x',100,at('state/again'))
  const job=prepareJob(next.jobs[0],root)
  expect(job.text).toMatch(/later/)
  expect(job.text).not.toContain('Garden trial')
  const day=read(at('conversations/'+job.day+'.md'))
  expect(day.match(/## TL;DR/g)).toHaveLength(1)
  expect(day.match(/## Thread/g)).toHaveLength(2)
  expect(day.indexOf('## TL;DR')).toBeLessThan(day.indexOf('# '+job.day))
},15000)
test('bad sibling stays pending, healthy lane commits once and only residual is retried',async()=>{
  const {plan,root,at}=setup(3)
  const calls:string[]=[]
  const limits={parallel:3,size:1,bytes:4096}
  await expect(drain(plan,root,limits,async ([j])=>{
    calls.push(j.file)
    return j.file==='1.md'?{}:response()
  },noop)).rejects.toThrow('incomplete plan')
  expect(pendingDistill(plan).pending.length).toBe(1)
  expect(calls.sort()).toEqual(['0.md','1.md','1.md','2.md'])
  const result=await drain(plan,root,limits,async ([j])=>{
    expect(j.file).toBe('1.md')
    return response()
  },noop)
  expect(result.acknowledged).toBe(3)
  expect(read(at('topics/garden.md')).match(/\[\[/g)).toHaveLength(3)
},15000)
test('altered raw cannot be silently committed',async()=>{
  const {plan,root,at}=setup()
  const before=read(at('topics/garden.md'))
  await expect(drain(plan,root,limits,async ([j])=>{
    if (j.file==='1.md') writeFileSync(at('raw/1.md'),read(at('raw/1.md')).replace('Garden','Changed'))
    return response()
  },noop)).rejects.toThrow()
  expect(read(at('topics/garden.md'))).toEqual(before)
  expect(pendingDistill(plan).pending.length).toBe(2)
})
test('retry only rejected notes, split an untrustworthy envelope, report safe codes',async()=>{
  const {plan,root}=setup(4)
  const counts:number[]=[],events:string[]=[]
  const res=await drain(plan,root,{...limits,size:4},async (jobs,_context,repair)=>{
    counts.push(jobs.length)
    if(counts.length===4){
      expect(repair).toEqual(['evidence'])
      return {rows:[{id:0,notes:[{...fact(),kind:'review',topic:''}]}]}
    }
    if(counts.length===1) return {rows:jobs.map((_,id)=>({id:0,notes:[fact()]}))}
    return {rows:jobs.map((_,id)=>({id,notes:[counts.length===2&&id===0?{...fact(),kind:'known',detail:'UNTRUSTED_TEXT'}:fact()]}))}
  },p=>events.push(JSON.stringify(p)))
  expect(counts).toEqual([4,2,2,1])
  expect(res.acknowledged).toBe(4)
  expect(res.reviews).toBe(1)
  expect(res.retries).toBe(3)
  expect(events.join()).toMatch(/coverage/)
  expect(events.join()).toMatch(/evidence/)
  expect(events.join()).not.toMatch(/UNTRUSTED_TEXT/)
},15000)
test('a permanent bad row does not block later waves',async()=>{
  const {plan,root}=setup(5)
  await expect(drain(plan,root,limits,async([job])=>job.file==='4.md'?{}:response(),noop))
    .rejects.toThrow('incomplete plan')
  expect(pendingDistill(plan).pending).toHaveLength(1)
},15000)
test('executor error does not fan out; trusted sibling already published',async()=>{
  const {plan,root}=setup(4)
  let calls=0
  const seen:string[]=[]
  await expect(drain(plan,root,limits,async ([job])=>{
    calls++
    if(job.file==='3.md')throw Error('PRIVATE_FIXTURE')
    return response()
  },p=>seen.push(JSON.stringify(p)))).rejects.toThrow('executor stopped')
  expect(calls).toBe(2)
  expect(pendingDistill(plan).pending).toHaveLength(3)
  expect(seen.join()).toContain('executor')
  expect(seen.join()).not.toContain('PRIVATE_FIXTURE')
},15000)
test('a failed daily write is resumable without re-extraction or duplicates',async()=>{
  const {plan,root,at,jobs}=setup(1)
  const dest=at('conversations/'+jobs[0].day+'.md')
  symlinkSync(at('topics/garden.md'),dest)
  await expect(drain(plan,root,limits,async()=>response(),noop)).rejects.toThrow()
  expect(pendingDistill(plan).pending).toHaveLength(1)
  rmSync(dest)
  const fail=async()=>{throw Error('must not re-extract')}
  await drain(plan,root,limits,fail,noop)
  expect(read(at('topics/garden.md')).match(/Plant in spring/g)).toHaveLength(1)
  expect(read(dest).match(/Plant in spring/g)).toHaveLength(1)
  expect((await drain(plan,root,limits,fail,noop)).batches).toBe(0)
  expect(read(at('state/distill-intents.json')).trim()).toBe('{}')
},12000)
test('same fact, provenance merged, uncertain observations go to review only',()=>{
  const {jobs,root,at}=setup(3)
  new Writer(root,at('state')).commit(jobs.map((job,i)=>({job,notes:i<2?[fact()]:[
    {...fact('Unverified'),kind:'review',topic:''},
  ]})))
  expect(read(at('topics/garden.md'))).toMatch(/Plant in spring — \[\[0\]\] \[\[1\]\]/)
  expect(read(at('topics/garden.md'))).not.toContain('Unverified')
  expect(read(at('pending-topics/'+jobs[0].day+'-review.md'))).toContain('Unverified')
  expect(read(at('conversations/'+jobs[0].day+'.md')).match(/## Thread/g)).toHaveLength(2)
},10000)

test('identical serial and parallel projections on a fixed workload',async()=>{
  // Measured wall time is diagnostic only. Assert concurrency and content, not CI load.
  const cases=[]
  for(const parallel of [1,2,3]) {
    const {plan,root,at,jobs}=setup(6)
    let active=0,peak=0
    const started=Date.now()
    const res=await drain(plan,root,{...limits,parallel},async ([job])=>{
      peak=Math.max(peak,++active)
      await new Promise(r=>setTimeout(r,1000))
      active--
      return response('Trial '+job.file)
    },noop)
    const millis=Date.now()-started
    expect(peak).toBe(parallel)
    expect(res.acknowledged).toBe(6)
    cases.push({parallel,millis,doc:read(at('topics/garden.md')),day:read(at('conversations/'+jobs[0].day+'.md'))})
  }
  expect(new Set(cases.map(c=>c.doc)).size).toBe(1)
  expect(new Set(cases.map(c=>c.day)).size).toBe(1)
  console.log('Synthetic one-second extractions, six single-item batches (ms):',cases.map(c=>c.millis))
},90000)

test('daily pagination preserves summaries; replay across parts does not copy facts',()=>{
  const {root,at,jobs}=setup(2)
  const [a,b]=jobs
  const main=at('conversations/'+a.day+'.md'), next=main.replace('.md','-part2.md')
  const old='## TL;DR\n\nHuman summary retained\n\n# Day\n\n'+'old content\n'.repeat(990)
  writeFileSync(main,old+'- Plant in spring — [[0]]\n')
  const writer=new Writer(root,at('state'))
  writer.commit([{job:a,notes:[fact()]},{job:b,notes:[fact('Summer planting')]}])
  expect(read(main)).toContain('Human summary retained')
  expect(read(main).match(/## TL;DR/g)).toHaveLength(1)
  expect(read(next)).not.toContain('Plant in spring')
  expect(read(next)).toContain('Summer planting')
  expect(read(main)).toContain('continued [['+a.day+'-part2]]')
},15000)
test('a damaged write intent never acknowledges a pending snapshot',async()=>{
  const {at,root,jobs,plan}=setup(1)
  writeFileSync(at('state/distill-intents.json'),JSON.stringify({[jobs[0].key]:[]}))
  await expect(drain(plan,root,limits,async()=>response(),noop)).rejects.toThrow()
  expect(pendingDistill(plan).complete).toBe(false)
})
test('mutable frontmatter cannot leak an uncommitted acknowledgement',()=>{
  const text='---\nid: test-cache\ndistilled: false\n---\nitem'
  parseFrontmatter(text).data.distilled=true
  expect(parseFrontmatter(text).data.distilled).toBe(false)
})
