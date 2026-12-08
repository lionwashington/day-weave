// Adapter only: the data/algorithms stay in the installed KA skills and CLIs.
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {readFile,realpath,mkdtemp,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {dirname,isAbsolute,join,relative} from 'node:path'
import {dep} from './deps.mjs'
import {visibleSkills,workflowGuide} from './workflow-guides.mjs'
import {publicLookup} from './brief-public.mjs'
const {z}=dep('zod')
const run=promisify(execFile), word=z.string().min(1).max(512).regex(/^[^-\x00-\x1f][^\x00]*$/)
const date=z.iso.date(),stamp=z.iso.datetime({offset:true}), ident=z.string().regex(/^[a-zA-Z0-9._:][a-zA-Z0-9._:-]{0,199}$/)
const days=z.number().int().min(1).max(366), actions=new Map()
function add(name,desc,fields,fn,write=false){actions.set(name,{name,desc,schema:z.strictObject(fields),fn,write})}
const doc=(script,args=[])=>({bin:process.execPath,args:[script,...args]})
const account={account:ident}, span={from:date,to:date}
add('brief_public_lookup','Daily brief only: sourced public city forecast, dated market bars, or news feed. No private addresses or personal text. section=weather: city and optional ISO region; quotes: symbols array; news: omit region for world, set region for local.',{section:z.enum(['weather','quotes','news']),city:z.string().max(47).optional(),region:z.string().regex(/^[A-Z]{2}$/).optional(),symbols:z.array(z.string().max(15)).max(8).optional()},async a=>({data:await publicLookup(a)}))
add('skill_list','List enabled KA workflow instructions.',{},(_a,c)=>({data:visibleSkills(c)}))
add('skill_read','Read approved KA Skill instructions or one relative references/*.md. Use before performing a workflow.',{skill:ident,reference:z.string().regex(/^references\/[A-Za-z0-9_.-]+\.md$/).optional()},async(a,c)=>{
 if(!visibleSkills(c).includes(a.skill))throw Error('skill_not_allowed')
 const view=workflowGuide(a.skill,c,a.reference)
 const root=await realpath(join(c.ka,'kb','skills',a.skill)), f=await realpath(join(root,a.reference||'SKILL.md'))
 if(relative(root,f).startsWith('..')||isAbsolute(relative(root,f)))throw Error('invalid_reference')
 if(view!==null)return {text:view}
 const b=await readFile(f);if(b.length>128*1024)throw Error('too_large');return {text:b.toString()}
})
add('todo_plan','Read the actual execution board; calendar checked only when explicitly requested.',{date:date.optional(),calendar:z.boolean().optional()},(a,c)=>doc(join(c.ka,'kb/ops/todo-plan.mjs'),['plan',...(a.date?['--date',a.date]:[]),...(a.calendar?['--calendar',join(c.cwd,'data/planning/calendar-snapshot.json')]:[])]))
add('todo_update','Modify one existing task after operator review of the change; use the current board hash. If not applied, tell the user and continue with any remaining questions; never repeat a write automatically.',{expected_hash:z.string().regex(/^[0-9a-f]{64}$/),task:z.record(z.string(),z.unknown())},(a,c)=>({...doc(join(c.ka,'kb/ops/todo-plan.mjs'),['update','--expected-hash',a.expected_hash,'--apply']),task:a.task}),true)
const coros=(a,c)=>doc(join(c.ka,'kb/skills/coros-health/scripts/coros-health.mjs'),[a.action,'--workspace',c.cwd,...(a.days?['--days',String(a.days)]:[]),...(a.from?['--from',a.from]:[]),...(a.to?['--to',a.to]:[])])
add('coros_read','Read offline activity, splits, or wellness cache. Do not substitute stale data for today.',{action:z.enum(['analyze-latest','compare','wellness-trend','validate']),days:days.optional()},coros)
add('coros_sync','Incremental official sync; distinguishes partial/offline. No login or repair.',{action:z.enum(['sync','wellness-sync','sync-fit']),from:date.optional(),to:date.optional()},coros,true)
add('coros_wellness_refresh','Daily brief: incremental remote wellness read + local cache update only; never sync FIT, authorize, or repair. Report partial failures.',{},(_a,c)=>coros({action:'wellness-sync'},c))
add('coros_details','Inspect the official tool schema, list cached records, or read one cached record. Never makes a remote call.',{action:z.enum(['details-schema','details-list','details-read']),tool:ident.optional(),date:date.optional(),key:word.optional(),limit:z.number().int().min(1).max(50).default(10)},(a,c)=>doc(join(c.ka,'kb/skills/coros-health/scripts/coros-health.mjs'),[a.action,'--workspace',c.cwd,'--limit',String(a.limit),...(a.tool?['--tool',a.tool]:[]),...(a.date?['--date',a.date]:[]),...(a.key?['--key',a.key]:[])]))
const kitchen=(a,c)=>doc(join(c.ka,'kb/skills/kitchen-planner/scripts/kitchen-planner.mjs'),[...a.action.split(' '),'--workspace',c.cwd,...(a.query?['--query',a.query]:[]),...(a.id?['--id',a.id]:[]),...(a.date?['--date',a.date]:[]),...(a.payload?['--json',JSON.stringify(a.payload)]:[])])
const kArgs={query:word.optional(),id:ident.optional(),date:date.optional(),payload:z.record(z.string(),z.unknown()).optional()}
add('kitchen_read','Use the existing deterministic ingredient, inventory, nutrition, and meal planner.',{action:z.enum(['ingredient search','ingredient list','ingredient show','inventory list','equipment list','profile show','recipe list','recipe calculate','recipe compare','plan evaluate','nutrition calculate','day summary','week summary']),...kArgs},kitchen)
add('kitchen_record','Record only confirmed actual changes using the original skill and its operation/version checks.',{action:z.enum(['ingredient add','ingredient update','inventory add','inventory adjust','equipment set','recipe add','recipe update','meal log','menu save','cook confirm','operation undo']),payload:z.record(z.string(),z.unknown())},kitchen,true)
const gog=(c,a,args)=>{
 if(!c.gog||!Object.hasOwn(c.accounts,a.account)||(args[0]==='calendar'&&c.calendarAccounts&&!c.calendarAccounts.includes(a.account)))throw Error('account_unavailable')
 return {bin:c.gog,args:['--no-input','--json','-a',c.accounts[a.account],...args]}
}
add('google_accounts','List operator-configured account aliases, not credentials.',{},(_a,c)=>({data:Object.keys(c.accounts)}))
add('document_text','Extract bounded text from selected workspace PDF pages; never runs OCR or follows links.',{path:z.string().min(1).max(512),page:z.number().int().min(1).default(1),count:z.number().int().min(1).max(8).default(1)},(a,c)=>{
 const parts=a.path.split('/');if(!c.pdfPython||!c.documents.includes(parts[0])||parts.some(k=>!k||k.startsWith('.')||k.includes('\\'))||!a.path.toLowerCase().endsWith('.pdf'))throw Error('document_not_allowed')
 return {bin:c.pdfPython,args:['-I',fileURLToPath(new URL('./pdf-pages.py',import.meta.url)),a.path,String(a.page),String(a.count)]}
})
add('gmail_search','Search Gmail via the configured gogcli read scope.',{...account,query:word,limit:z.number().int().min(1).max(100).default(20)},(a,c)=>gog(c,a,['gmail','search',a.query,'--max',String(a.limit)]))
add('gmail_get','Get a Gmail message.',{...account,id:ident},(a,c)=>gog(c,a,['gmail','get',a.id]))
add('gmail_thread','Get a whole Gmail conversation, not just one message.',{...account,id:ident},(a,c)=>gog(c,a,['gmail','thread','get',a.id]))
add('gmail_send','Send after operator confirmation; optional reply-to message id.',{...account,to:z.email(),subject:word,body:z.string().min(1).max(16384),reply_to:ident.optional()},(a,c)=>gog(c,a,['gmail','send','--to',a.to,'--subject',a.subject,'--body',a.body,...(a.reply_to?['--reply-to-message-id',a.reply_to]:[])]),true)
add('calendar_list','List events in the selected date window.',{...account,...span},(a,c)=>gog(c,a,['calendar','events','--from',a.from,'--to',a.to]))
const calendarTarget={...account,calendar:word}
const popup=z.strictObject({method:z.literal('popup'),minutes:z.number().int().min(0).max(40320)})
const overrides=z.array(popup).min(1).max(5).refine(xs=>new Set(xs.map(x=>x.minutes)).size===xs.length,'duplicate reminder').meta({uniqueItems:true})
const eventExtras={
 description:z.string().max(8192).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/).optional().describe('Multiline event notes. On update, omit to preserve, or send "" to clear.'),
 reminders:z.union([z.strictObject({overrides}),z.strictObject({useDefault:z.literal(true)})]).optional().describe('Replace all custom reminders with 1–5 distinct popup overrides (minutes before start); useDefault:true explicitly restores calendar defaults. Omit to preserve on update.'),
}
function eventWrite(a,c,update){
 const flags=[]
 for(const k of ['summary','from','to','description'])if(a[k]!==undefined)flags.push('--'+k+'='+a[k])
 if(a.reminders?.useDefault)flags.push('--reminder=')
 else if(a.reminders)for(const {minutes} of a.reminders.overrides)flags.push('--reminder=popup:'+minutes+'m')
 if(!flags.length)throw Error('empty_calendar_patch')
 return gog(c,a,['calendar',update?'update':'create',a.calendar,...(update?[a.id]:[]),...flags])
}
add('calendar_create','Create a calendar event after review.',{...calendarTarget,summary:word,from:stamp,to:stamp,...eventExtras},(a,c)=>eventWrite(a,c,false),true)
add('calendar_update','Patch only supplied event fields after review; provide at least one change.',{...calendarTarget,id:ident,summary:word.optional(),from:stamp.optional(),to:stamp.optional(),...eventExtras},(a,c)=>eventWrite(a,c,true),true)
add('calendar_delete','Delete only the confirmed event.',{...account,calendar:word,id:ident},(a,c)=>gog(c,a,['calendar','delete',a.calendar,a.id,'--force']),true)
export const catalog=actions
export async function invokeDaily(name,args,c){
 const a=actions.get(name),input=a.schema.parse(args)
 if(input.from&&input.to&&Date.parse(input.from)>Date.parse(input.to))throw Error('invalid_range')
 const job=await a.fn(input,c)
 if('data' in job)return JSON.stringify(job.data)
 if('text' in job)return job.text
 // Never source a keyring inside the agent or export the host environment.
 // A configured gog wrapper may load its keyring for its own process only.
 const health=name==='coros_sync'||name==='coros_wellness_refresh'
 const capabilityEnv=health?{COROS_MCP_CACHE_ROOT:join(c.ka,'config/coros-mcp'),...(name==='coros_sync'?{COROS_SECRETS_FILE:join(c.ka,'config/secrets.yaml')}:{})}:
   job.bin===c.gog?{...(c.gogConfig?{XDG_CONFIG_HOME:c.gogConfig}:{}),...(c.gogData?{XDG_DATA_HOME:c.gogData}:{})}:{}
 let temp
 try{
  if(job.task){temp=await mkdtemp(join(tmpdir(),'workshop-task-'));const file=join(temp,'task.json');await writeFile(file,JSON.stringify(job.task),{mode:0o600});job.args.push('--task',file)}
  const {stdout}=await run(job.bin,job.args,{cwd:c.cwd,env:{HOME:c.serviceHome,PATH:dirname(process.execPath)+':/usr/local/bin:/usr/bin:/bin',KA_HOME:c.ka,LANG:'C.UTF-8',...capabilityEnv},timeout:health?180000:30000,maxBuffer:1024*1024,killSignal:'SIGKILL'})
  return JSON.stringify(JSON.parse(stdout))
 }finally{if(temp)await rm(temp,{recursive:true,force:true})}
}
