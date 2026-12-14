import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { atomicUpdateText } from '../capture/atomic-update.js'
import { acknowledgeCaptureSnapshot } from '../capture/snapshot.js'
import { serializeWithFrontmatter } from '../knowledge-store/markdown.js'
import { prepareJob, type Job } from './batch.js'
import { Note } from './extract.js'

export type Row = { job: Job; notes: Note[] }
type Entry = { job: Job; note: Note }
const labels = {
  events:'Core events', corrections:'Anchor corrections', lessons:'Lessons',
  numbers:'Numeric anchors', carry:'Carry-over',
}

function safeDirectory(root:string, sub:string) {
  const dir = join(root,sub)
  if (!existsSync(dir)) mkdirSync(dir,{mode:0o700})
  if (!lstatSync(dir).isDirectory()) throw Error('unsafe directory')
  return dir
}

function checkFile(file:string) {
  if (existsSync(file) && !lstatSync(file).isFile()) throw Error('unsafe file')
}

function update(file:string, transform:(old:string)=>string) {
  checkFile(file)
  let expected=''
  atomicUpdateText(file, old=>expected=transform(old??''))
  if (!expected || readFileSync(file,'utf8')!==expected) throw Error('projection changed')
}

function digest(old:string, entries:Entry[]) {
  const heading = /^## TL;DR[ \t]*\r?$/m.exec(old)
  const start = heading?.index ?? old.match(/^---\r?\n[\s\S]*?\n---\r?\n/)?.[0].length ?? 0
  // Edit only the summary, never rewrite someone else's thread or frontmatter.
  const section = heading ? old.slice(start).split(/\n(?=#|---)/,1)[0].trimEnd() : ''
  const anchors = Object.entries(labels)
  const managed = section.split(/\r?\n/).filter(Boolean).length===6 && anchors.every(([,name])=>section.includes('- **'+name+'**: '))
  const before = old.slice(0,start)
  let after = old.slice(start+section.length)
  const lines = anchors.map(([key,label])=>{
    const prefix='- **'+label+'**: '
    const prev = section.split('\n').find(x=>x.startsWith(prefix))?.slice(prefix.length)
    const briefs = entries.filter(e=>e.note.anchor===key).map(e=>(e.note.kind==='review'?'[Review] ':'')+e.note.brief.trim()).reverse()
    if (prev && prev!=='—') briefs.push(...prev.split(' · '))
    const text=[...new Set(briefs)].join(' · ')
    return prefix+(text.length>70 ? text.slice(0,69)+'…' : text || '—')
  })
  // Preserve a custom summary verbatim as context on conversion.
  if (section && !managed) after='\n\n'+section.replace(/^## TL;DR/,'### Earlier summary')+after
  return before+'## TL;DR\n\n'+lines.join('\n')+'\n\n'+after.trimStart()
}

function description(note:Note) {
  return (note.kind==='review' ? '[Review] ' : '')+note.detail.trim()
}

function render(body:string, entries:Entry[], daily:boolean) {
  const numbered = [...body.matchAll(/^## (?:Thread|主线) (\d+)/gm)].map(m=>Number(m[1]))
  let n = Math.max(0,...numbered)
  const lines=body.trimEnd().split('\n')
  for (const {job,note} of entries) {
    const ref='[['+job.file.slice(0,-3)+']]'
    const detail=description(note)
    const line='- '+(daily?'':job.day+' · ')+detail+' — '
    const same=lines.findIndex(s=>s.startsWith(line+'[['))
    if (same>=0) {
      if (!lines[same].includes(ref)) lines[same]+=' '+ref
      continue
    }
    if(daily) lines.push('', '## Thread '+(++n)+': '+note.brief.trim(),'')
    lines.push(line+ref)
  }
  return lines.join('\n')+'\n'
}

function daily(root:string,day:string,entries:Entry[]) {
  const dir=safeDirectory(root,'conversations')
  const file=join(dir,day+'.md')
  const part=(n:number)=>join(dir,day+(n===1?'':'-part'+n)+'.md')
  const parts=readdirSync(dir).filter(f=>f.startsWith(day+'-part')&&/^-part[0-9]+\.md$/.test(f.slice(10)))
  let index=Math.max(1,...parts.map(f=>Number(f.slice(15,-3))))
  const header=()=>serializeWithFrontmatter({title:day+' daily',date:day,tags:['daily']},'# '+day+'\n')
  update(file,old=>digest(old||header(),entries))
  // A previous attempt may have published a page but crashed before ack.
  // Check provenance across parts, not just the current tail.
  const written=new Set<string>()
  for (const path of [file,...parts.map(p=>join(dir,p))]) {
    checkFile(path)
    for (const line of readFileSync(path,'utf8').split('\n')) {
      const cut=line.indexOf(' — [[')
      if (cut<0 || !line.startsWith('- ')) continue
      for(const m of line.slice(cut).matchAll(/\[\[([^\]]+)\]\]/g))
        written.add(line.slice(2,cut)+'\0'+m[1])
    }
  }
  const todo=entries.filter(({note,job})=>!written.has(description(note)+'\0'+job.file.slice(0,-3)))
  while(todo.length){
    const tail=part(index)
    const text=readFileSync(tail,'utf8')
    const room=Math.floor((996-text.split('\n').length)/4)
    if (room>0) {
      const next=todo.splice(0,room)
      update(tail,old=>render(old,next,true))
      continue
    }
    const previous=day+(index>1?'-part'+index:'')
    const link='→ continued [['+day+'-part'+(index+1)+']]'
    update(tail,old=>old.includes(link)?old:old.trimEnd()+'\n\n'+link+'\n')
    index++
    update(part(index),old=>old||serializeWithFrontmatter(
      {title:day+' daily',date:day,tags:['daily'],part:index},'← [['+previous+']]\n'))
  }
}

function group(groups:Map<string,Entry[]>, key:string, entry:Entry) {
  if (!groups.has(key)) groups.set(key,[])
  groups.get(key)!.push(entry)
}

// A durable intent survives a crash between any two Markdown writes/acks.
// Replay the exact same notes, not a second model interpretation.
export class Writer {
  private intent:string
  private saved:Record<string,Note[]>
  constructor(private root:string, state:string) {
    this.intent=join(state,'distill-intents.json')
    checkFile(this.intent)
    this.saved=existsSync(this.intent)?JSON.parse(readFileSync(this.intent,'utf8')):{}
  }

  staged(job:Job) {
    const notes=this.saved[job.key]
    if (notes!==undefined && (!Array.isArray(notes)||!notes.length||notes.length>12))
      throw Error('invalid write intent')
    return notes?.map(n=>Note.parse(n))
  }

  private flush() {
    atomicUpdateText(this.intent,()=>JSON.stringify(this.saved)+'\n')
  }

  // Checkpoint validated output before waiting for another model call.
  // No projection or acknowledgement is made until ordered publication.
  remember(rows:Row[]) {
    for (const {job,notes} of rows) {
      if (this.saved[job.key]) throw Error('duplicate write intent')
      this.saved[job.key]=notes
    }
    this.flush()
  }

  commit(rows:Row[]) {
    const docs=new Map<string,Entry[]>(), days=new Map<string,Entry[]>()
    for (const {job,notes} of rows) {
      if (prepareJob(job.path,this.root).key!==job.key) throw Error('changed snapshot')
      for (const note of notes) {
        if(note.kind==='noise') continue
        let target:string
        if(note.kind==='review') {
          target=join(safeDirectory(this.root,'pending-topics'),job.day+'-review.md')
        } else {
          if (!/^[\p{L}\p{N}][\p{L}\p{N}._ -]*$/u.test(note.topic)) throw Error('unsafe topic')
          target=join(safeDirectory(this.root,'topics'),note.topic+'.md')
          if (!lstatSync(target).isFile()) throw Error('topic removed')
          if(note.kind==='known') {
            if (!readFileSync(target,'utf8').includes(note.detail)) throw Error('evidence changed')
            continue
          }
        }
        group(docs,target,{job,note})
        group(days,job.day,{job,note})
      }
      this.saved[job.key]=notes
    }
    this.flush()
    for (const [target,entries] of docs) update(target,old=>render(old||
      serializeWithFrontmatter({title:'Review '+entries[0].job.day},'# Review\n'),entries,false))
    for (const [day,entries] of days) daily(this.root,day,entries)
    for (const {job,notes} of rows) {
      const topics=notes.map(n=>n.topic).filter(Boolean)
      const ack=acknowledgeCaptureSnapshot(job.path,topics)
      if (ack.status==='conflict') throw Error('snapshot conflict')
      delete this.saved[job.key]
    }
    this.flush()
  }
}
