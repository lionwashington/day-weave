// Per-mate, on-demand capability projection. No global registrar or new daemon.
import {configured,localFetch} from '../../../../shared/ops/local-auth.mjs'
import {createServer} from 'node:http'
import {randomBytes} from 'node:crypto'
import {open,lstat,realpath,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {constants} from 'node:fs'
import {join,isAbsolute,resolve,relative} from 'node:path'
import {dep} from './deps.mjs'
import {catalog,invokeDaily} from './daily-tools.mjs'
import {accountTool} from './workflow-guides.mjs'
const {z}=dep('zod')
const {Server}=dep('@modelcontextprotocol/sdk/server/index.js')
const {StreamableHTTPServerTransport}=dep('@modelcontextprotocol/sdk/server/streamableHttp.js')
const {ListToolsRequestSchema,CallToolRequestSchema}=dep('@modelcontextprotocol/sdk/types.js')
const {Client}=dep('@modelcontextprotocol/sdk/client/index.js')
const {StreamableHTTPClientTransport}=dep('@modelcontextprotocol/sdk/client/streamableHttp.js')
const {StdioClientTransport}=dep('@modelcontextprotocol/sdk/client/stdio.js')
const id=z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),abs=z.string().refine(isAbsolute),names=z.array(id).max(128)
const rpcUrl=z.string().refine(v=>{try{const u=new URL(v);return u.protocol==='http:'&&['127.0.0.1','[::1]'].includes(u.hostname)&&!u.username&&!u.password&&!u.hash&&!Array.from(u.searchParams.keys()).some(k=>!['name','mode'].includes(k))}catch{return false}})
const acl={read:names.default([]),confirm:names.default([])}
const Source=z.discriminatedUnion('type',[z.strictObject({type:z.literal('http'),url:rpcUrl,...acl}),z.strictObject({type:z.literal('stdio'),command:abs,args:z.array(z.string()).max(32),...acl})])
const Schema=z.strictObject({version:z.literal(1),permissions:z.enum(['codex','review']).default('codex'),skills:names.default([]),daily:names.default([]),unattended:names.default([]),sources:z.array(Source).max(32).default([]),gog:abs.optional(),gogConfig:abs.optional(),gogData:abs.optional(),calendarAccounts:names.optional(),pdfPython:abs.optional(),documents:names.default([]),accounts:z.record(id,z.string().min(1).max(254)).default({}),serviceHome:abs.optional()})
const fail=()=>{throw Error('invalid_tool_policy')}
export function parsePolicy(raw){
 const mateName=z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).refine(n=>n!=='all')
 const peerReplies=z.union([z.literal('workshop'),z.record(mateName,z.array(mateName).max(64))]).default('workshop')
 const p=Schema.extend({peerShell:z.boolean().default(false),peerReplies}).parse(raw),all=new Set()
 if(p.calendarAccounts?.some(a=>!Object.hasOwn(p.accounts,a)))fail()
 for(const n of [...p.daily,...p.sources.flatMap(s=>[...s.read,...s.confirm])]){
  if(all.has(n))fail();all.add(n)
 }
 if(p.daily.some(n=>!catalog.has(n)))fail()
 // Never classify an unknown external tool as a trusted read. E.g. Playwright
 // can drive a logged-in browser, and channel sends can contact a real person.
 const knownReads=new Set(['kb_search','kb_read_topic','kb_list_topics','kb_status','list_channels'])
 if(p.sources.some(s=>s.read.some(n=>!knownReads.has(n))))fail()
 const eligible=new Set([...p.daily.filter(n=>!catalog.get(n).write),...p.sources.flatMap(s=>s.read)])
 if(p.unattended.some(n=>!eligible.has(n)))fail()
 return p
}
export async function loadPolicy(config,mate,cwd){
 if(!isAbsolute(config)||!id.safeParse(mate).success)fail()
 const dir=join(config,'antigravity-tools'),f=join(dir,mate+'.json')
 let d;try{d=await lstat(dir)}catch(e){if(e.code==='ENOENT')return null;throw e}
 if(!d.isDirectory()||d.uid!==process.getuid()||(d.mode&0o077)||await realpath(dir)!==resolve(dir))fail()
 const rel=relative(await realpath(cwd),dir);if(rel===''||(!rel.startsWith('..'+ '/')&&rel!=='..'&&!isAbsolute(rel)))fail()
 let h,inherited=false
 for(const path of [f,join(dir,'.default.json')]){
  try{h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);inherited=path!==f;break}
  catch(e){if(e.code!=='ENOENT')throw e}
 }
 if(!h)return null
 try{const s=await h.stat();if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)||s.size>65536)fail()
   const raw=JSON.parse(await h.readFile('utf8'))
   if(inherited)for(const source of raw.sources||[])if(source.type==='http'){
     const u=new URL(source.url);if(u.searchParams.get('name')==='{mate}'){u.searchParams.set('name',mate);source.url=u.href}
   }
   const p=parsePolicy(raw)
   const noKB=await lstat(join(config,'kb-disabled')).then(s=>s.isFile(),e=>{
     if(e.code!=='ENOENT')throw e
     return false
   })
   if(noKB){
     const keep=name=>!name.startsWith('kb_')
     p.skills=p.skills.filter(name=>name!=='kb')
     p.unattended=p.unattended.filter(keep)
     p.sources=p.sources.map(s=>({...s,read:s.read.filter(keep),confirm:s.confirm.filter(keep)}))
       .filter(s=>s.read.length||s.confirm.length)
   }
   for(const source of p.sources)if([...source.read,...source.confirm].some(n=>['reply','list_channels','send_to_channel'].includes(n))){
     if(source.type!=='http')fail();const q=new URL(source.url).searchParams;if(q.get('mode')!=='tools'||q.get('name')!==mate)fail()
   }
   return p
 }finally{await h.close()}
}
const asText=text=>({content:[{type:'text',text}]})
const error=code=>({...asText(code),isError:true})
const deniedCodes=new Map([['invalid','invalid_or_unreviewable_change'],['already_attempted','peer_reply_already_attempted'],['stale','board_changed'],['overlap','another_review_pending'],['disconnected','confirmation_unavailable']])
export async function startGateway({policy,cwd,ka,home,confirm=async()=>false,isActive=()=>true,isBriefActive=()=>false,onResult=()=>{}}){
 if(!policy)return {servers:[],close:async()=>{}}
 const p=parsePolicy(policy),privateHome=p.serviceHome?null:await mkdtemp(join(tmpdir(),'workshop-tools-'))
 const serviceHome=await realpath(p.serviceHome||privateHome)
 const inside=(root,path)=>{const r=relative(root,path);return !r||(!r.startsWith('../')&&r!=='..'&&!isAbsolute(r))}
 if(inside(cwd,serviceHome)||inside(home,serviceHome)||inside(serviceHome,home))fail()
 const defs=new Map(),links=[],clients=new Set(),failed=new Set()
 const ctx={...p,cwd,ka,serviceHome,hasTool:n=>defs.has(n)}
 const briefLookup=p.skills.includes('daily-brief')&&p.daily.includes('skill_read')
 for(const name of new Set([...p.daily,...(briefLookup?['brief_public_lookup']:[])])){
  if(accountTool(name)&&(!p.gog||!Object.keys(p.accounts).length||name.startsWith('calendar_')&&p.calendarAccounts?.length===0))continue
  const d=catalog.get(name);defs.set(name,{description:d.desc,inputSchema:z.toJSONSchema(d.schema,{target:'draft-7'}),write:d.write,run:async a=>asText(await invokeDaily(name,a,ctx))})}
 // Connect lazily, and close only this mate's clients. Do not publish upstream
 // descriptions (KB includes topic names) or unapproved schemas to the model.
 for(const s of p.sources){
  let cached
   const forget=c=>{if(!clients.delete(c))return;cached=null}
   const stale=e=>s.type==='http'&&e?.code===404&&/Session not found; please reinitialize/i.test(e.message)
   const connect=()=>cached??=(async()=>{
   const c=new Client({name:'workshop-mate',version:'1'})
   const names=[...s.read,...s.confirm]
   const role=names.some(n=>['reply','list_channels','send_to_channel'].includes(n))?'channel':
     names.some(n=>['kb_status','kb_list_topics','kb_read_topic','kb_search'].includes(n))?'kb':null
   const transport=role&&configured()?{fetch:(url,init)=>localFetch(role,url,init)}:{}
   const t=s.type==='http'?new StreamableHTTPClientTransport(new URL(s.url),{...transport,requestInit:{redirect:'error'}}):new StdioClientTransport({command:s.command,args:s.args,cwd,env:{HOME:ctx.serviceHome,PATH:'/usr/local/bin:/usr/bin:/bin'},stderr:'ignore'})
   try{await c.connect(t,{timeout:4000});let cursor, pages=0;const m=new Map()
    do{const r=await c.listTools({cursor},{timeout:4000});for(const tool of r.tools)if(s.read.includes(tool.name)||s.confirm.includes(tool.name))m.set(tool.name,tool);cursor=r.nextCursor}while(cursor&&++pages<16)
    clients.add(c);c.onclose=()=>forget(c);return {c,m}
   }catch(e){await c.close().catch(()=>{});throw e}
  })().catch(e=>{cached=null;throw e})
  links.push(async()=>{const {c,m}=await connect();for(const [name,tool] of m){
   const write=s.confirm.includes(name)
   defs.set(name,{description:'Approved upstream tool: '+name,inputSchema:tool.inputSchema,write,run:async(a,turn)=>{
     let link=await connect()
     const reset=async()=>{forget(link.c);await link.c.close().catch(()=>{});link=await connect()}
     const call=()=>{
       if(!link.m.has(name)||isActive()!==turn)throw Error('stale_capability')
       return link.c.callTool({name,arguments:a},undefined,{timeout:30000})
     }
     // A restarted daemon may have forgotten just this MCP session. Probe
     // before side effects; an already-submitted write is NEVER replayed.
     if(write&&s.type==='http'){
       try{await link.c.listTools({},{timeout:4000})}catch(e){if(!stale(e))throw e;await reset()}
     }
     try{return await call()}catch(e){if(!stale(e))throw e;await reset();if(write)throw e;return call()}
   }})
  }})
 }
 async function discover(){await Promise.all(links.map((f,i)=>f().then(()=>failed.delete(i),()=>failed.add(i))))}
 const token=randomBytes(32).toString('hex'),serverName='workshop'+randomBytes(6).toString('hex')
 const http=createServer(async(req,res)=>{
  if(req.headers.host!=='127.0.0.1:'+http.address()?.port||req.url!=='/mcp'||req.headers.origin||req.headers.authorization!=='Bearer '+token){res.writeHead(403).end();return}
  if(req.method!=='POST'){res.writeHead(405).end();return}
  let server,transport
  try{let size=0;const chunks=[];for await(const b of req){size+=b.length;if(size>256*1024){res.writeHead(413).end();return}chunks.push(b)}
   const body=JSON.parse(Buffer.concat(chunks).toString())
   server=new Server({name:'workshop-tools',version:'1'},{capabilities:{tools:{}}})
   server.setRequestHandler(ListToolsRequestSchema,async()=>{await discover();return {tools:[...defs].map(([name,d])=>({name,description:d.description,inputSchema:d.inputSchema})),_meta:{unavailable_sources:failed.size}}})
   server.setRequestHandler(CallToolRequestSchema,async r=>{
    const turn=isActive();if(!turn)return error('no_active_turn')
    const n=r.params.name,a=r.params.arguments||{};let d=defs.get(n)
    if(n==='brief_public_lookup'&&(!briefLookup||!isBriefActive()))return error('daily_brief_only')
    if(!d){await discover();d=defs.get(n)}if(!d){if(isActive()===turn)onResult(n,false,false);return error('tool_unavailable')}
    try{
     if(d.write){
      const decision=await confirm(n,a)
      if(decision!==true){
       if(decision==='unchanged')return asText('unchanged: no write necessary; do not retry')
       return error((deniedCodes.get(decision)||'operator_confirmation_required')+': not executed; do not retry the same write')
      }
     }
     if(isActive()!==turn)return error('no_active_turn')
     const result=await d.run(a,turn)
     const oversized=JSON.stringify(result).length>1024*1024
     if(isActive()===turn)onResult(n,!result.isError&&(d.write||!oversized),d.write)
     if(oversized)return error('result_too_large')
     return result.isError?error('upstream_reported_failure'):result
    }catch{if(isActive()===turn)onResult(n,false,d.write);return error('tool_failed_or_invalid_arguments')}
   })
   transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true})
   res.once('close',()=>{void server.close().catch(()=>{})})
   await server.connect(transport);await transport.handleRequest(req,res,body)
  }catch{if(!res.headersSent)res.writeHead(400);res.end()}
 })
 await new Promise((ok,no)=>{http.once('error',no);http.listen(0,'127.0.0.1',ok)})
 const prefix='mcp_'+serverName+'_'
 const allowed=name=>typeof name==='string'&&name.startsWith(prefix)&&defs.has(name.slice(prefix.length))&&(name===prefix+'brief_public_lookup'?briefLookup&&isBriefActive():p.unattended.includes(name.slice(prefix.length)))
 const isMcp=t=>t?.kind==='other'&&typeof t.toolCallId==='string'&&t.toolCallId.startsWith('call_')
 return {autoRead:t=>isMcp(t)&&allowed(t.name),
   // Approves only entering our own gateway, NOT sending. The gateway
   // independently gates the actual validated arguments at execution time.
   gatedWrite:t=>isMcp(t)&&typeof t.name==='string'&&t.name.startsWith(prefix)&&defs.get(t.name.slice(prefix.length))?.write===true,
   servers:[{name:serverName,type:'http',url:'http://127.0.0.1:'+http.address().port+'/mcp',headers:[{name:'Authorization',value:'Bearer '+token}]}],close:async()=>{http.closeAllConnections();await new Promise(ok=>http.close(ok));await Promise.allSettled([...clients].map(c=>c.close()));if(privateHome)await rm(privateHome,{recursive:true,force:true})}}
}
