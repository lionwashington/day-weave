import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,symlink,chmod,rm} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {fixture} from '../labs/antigravity-acp/test/daily-fixture.mjs'
import {loadPolicy,parsePolicy,startGateway} from '../workshop/ops/runtimes/antigravity/tool-gateway.mjs'
import {dep} from '../workshop/ops/runtimes/antigravity/deps.mjs'
const {Client}=dep('@modelcontextprotocol/sdk/client/index.js'),{StreamableHTTPClientTransport}=dep('@modelcontextprotocol/sdk/client/streamableHttp.js')
async function setup(t,fn){
 const f=await fixture(),opts=await fn?.(f)||{},g=await startGateway({...f,...opts})
 const s=g.servers[0],transport=new StreamableHTTPClientTransport(new URL(s.url),{requestInit:{headers:{Authorization:s.headers[0].value}}})
 const c=new Client({name:'sandbox-client',version:'1'});await c.connect(transport)
 t.after(async()=>{await c.close();await g.close();await rm(f.dir,{recursive:true,force:true})})
 const call=(name,args={})=>c.callTool({name,arguments:args}),data=async(n,a)=>{const r=await call(n,a);assert.ok(!r.isError,r.content[0].text);return JSON.parse(r.content[0].text)}
 return {f,g,c,s,call,data}
}
test('expired channel MCP: reconnect/retry read, preflight write, never replay submitted write',async t=>{
 let sessions=0,current='',attempts=0,writes=0,loseAck=false
 const h=createServer(async(req,res)=>{
   if(req.method!=='POST'){res.writeHead(405).end();return}
   let body='';for await(const chunk of req)body+=chunk
   const {id,method,params}=JSON.parse(body)
   const send=(status,obj,headers={})=>{res.writeHead(status,{'content-type':'application/json',...headers});res.end(JSON.stringify(obj))}
   const stale=()=>send(404,{jsonrpc:'2.0',id,error:{code:-32001,message:'Session not found; please reinitialize'}})
   if(method==='initialize'){current='s'+(++sessions);send(200,{jsonrpc:'2.0',id,result:{protocolVersion:'2025-03-26',serverInfo:{name:'fixture',version:'1'},capabilities:{tools:{}}}},{'mcp-session-id':current});return}
   if(req.headers['mcp-session-id']!==current)return stale()
   if(!id){res.writeHead(202).end();return}
   if(method==='tools/list')return send(200,{jsonrpc:'2.0',id,result:{tools:['list_channels','send_to_channel'].map(name=>({name,inputSchema:{type:'object'}}))}})
   assert.equal(method,'tools/call');attempts++
   if(params.name==='send_to_channel'){writes++;if(loseAck){loseAck=false;current='lost';return stale()}}
   send(200,{jsonrpc:'2.0',id,result:{content:[{type:'text',text:'ok'}]}})
 })
 await new Promise(r=>h.listen(0,'127.0.0.1',r));t.after(()=>{h.closeAllConnections();h.close()})
 const {c,call}=await setup(t,f=>({policy:{...f.policy,sources:[{type:'http',url:'http://127.0.0.1:'+h.address().port+'/mcp?mode=tools&name=fixture',read:['list_channels'],confirm:['send_to_channel']}]},confirm:async()=>true}))
 await c.listTools();current='restart'
 assert.ok(!(await call('list_channels')).isError);assert.equal(sessions,2);assert.equal(attempts,1)
 current='restart2';assert.ok(!(await call('send_to_channel',{target:'receiver',text:'one'})).isError);assert.equal(writes,1)
 loseAck=true;assert.equal((await call('send_to_channel',{target:'receiver',text:'two'})).isError,true)
 assert.equal(writes,2);assert.ok(!(await call('list_channels')).isError)
})
test('policy opt-in: same cwd, different mates, symlinks/open permissions/extra fields/remote/pseudo-read denied',async t=>{
 const root=await mkdtemp(join(tmpdir(),'policy-')),dir=join(root,'antigravity-tools'),work=join(root,'w');t.after(()=>rm(root,{force:true,recursive:true}))
 await mkdir(work);assert.equal(await loadPolicy(root,'alpha',work),null);await mkdir(dir,{mode:0o700})
 const path=join(dir,'alpha.json');await writeFile(path,'{"version":1,"daily":["todo_plan"]}',{mode:0o600});assert.deepEqual((await loadPolicy(root,'alpha',work)).daily,['todo_plan']);assert.equal(await loadPolicy(root,'beta',work),null)
 await symlink(path,join(dir,'beta.json'));await assert.rejects(loadPolicy(root,'beta',work));await assert.rejects(loadPolicy(root,'alpha',root))
 await chmod(path,0o644);await assert.rejects(loadPolicy(root,'alpha',work))
 for(const extra of [{token:'fixture'},{daily:['todo_plan','todo_plan']},{sources:[{type:'http',url:'https://example.invalid/mcp'}]},{sources:[{type:'http',url:'http://127.0.0.1/mcp',read:['send_to_channel']}]}])assert.throws(()=>parsePolicy({version:1,...extra}))
})
test('SDK wire auth, list, no real paths in descriptions, missing/private skills and injected options denied',async t=>{
 const {call,c,s}=await setup(t);assert.equal((await fetch(s.url,{method:'POST'})).status,403)
 assert.equal((await fetch(s.url,{method:'POST',headers:{Authorization:s.headers[0].value,Origin:'http://evil.invalid'}})).status,403)
 assert.ok((await c.listTools()).tools.some(i=>i.name==='skill_read'))
 for(const [n,a] of [['skill_read',{skill:'not-authorized'}],['skill_read',{skill:'mail',reference:'../../x'}],['todo_plan',{file:'/etc/passwd'}],['gmail_search',{account:'demo',query:'--help'}],['gmail_get',{account:'other',id:'x'}]])assert.equal((await call(n,a)).isError,true)
 assert.match((await call('skill_read',{skill:'daily-brief'})).content[0].text,/review_candidates/)
})
test('unbound mail and calendar cannot leak operating instructions directly or via the daily brief',async t=>{
 const {call,c,data,g,s}=await setup(t,f=>({policy:{...f.policy,accounts:{},unattended:['gmail_search']}}))
 const listed=(await c.listTools()).tools.map(t=>t.name)
 for(const n of ['google_accounts','gmail_search','calendar_list'])assert.ok(!listed.includes(n))
 assert.equal(g.autoRead({kind:'other',toolCallId:'call_test',name:'mcp_'+s.name+'_gmail_search'}),false)
 const skills=await data('skill_list');assert.ok(skills.includes('daily-brief'));assert.ok(!skills.includes('mail')&&!skills.includes('calendar'))
 for(const n of ['mail','calendar'])assert.ok((await call('skill_read',{skill:n})).isError)
 const guide=(await call('skill_read',{skill:'daily-brief'})).content[0].text
 assert.match(guide,/todo_plan/);assert.match(guide,/Email: unavailable/);assert.match(guide,/Calendar: unavailable/)
 assert.doesNotMatch(guide,/gogcli|keyring|auth list|gmail_search|calendar_list/);assert.ok((await call('skill_read',{skill:'daily-brief',reference:'references/setup.md'})).isError)
})
test('calendar subset limits credentials per operation and advertises only safe aliases',async t=>{
 const {call}=await setup(t,f=>({policy:{...f.policy,accounts:{...f.policy.accounts,secondary:'secondary@example.invalid'},calendarAccounts:['demo']}}))
 assert.match((await call('skill_read',{skill:'calendar'})).content[0].text,/Calendar aliases: demo/)
 assert.equal((await call('calendar_list',{account:'secondary',from:'2031-01-01',to:'2031-01-02'})).isError,true)
 assert.ok(!(await call('calendar_list',{account:'demo',from:'2031-01-01',to:'2031-01-02'})).isError)
 assert.ok((await call('gmail_get',{account:'demo',id:'--help'})).isError)
})
const eventTarget={account:'demo',calendar:'primary'}, eventKey={...eventTarget,id:'fixture'}
const eventTime={summary:'Fixture',from:'2031-04-01T12:00:00Z',to:'2031-04-01T13:00:00Z'}
const fourPopups={overrides:[1440,180,120,60].map(minutes=>({method:'popup',minutes}))}
test('calendar patch wire schema, strict input, permissions and scoped argument vectors',async t=>{
 let allow=false
 const {c,call,data}=await setup(t,f=>({policy:{...f.policy,calendarAccounts:['demo']},confirm:async()=>allow}))
 const tools=(await c.listTools()).tools
 for(const [name,required] of [['calendar_create',['account','calendar','summary','from','to']],['calendar_update',['account','calendar','id']]]){
  const {inputSchema:s}=tools.find(t=>t.name===name)
  assert.equal(s.additionalProperties,false);assert.deepEqual(s.required.sort(),required.sort())
  assert.ok(s.properties.reminders && s.properties.description);assert.ok(!s.properties.location)
  const fields=name==='calendar_create'?{...eventTarget,...eventTime}:eventKey
  assert.equal((await call(name,{...fields,reminders:fourPopups})).isError,true)
 }
 allow=true
 for(const patch of [{},{location:'nowhere'},{description:null},{description:'bad\0text'},{description:'a'.repeat(8193)},
  {reminders:null},{reminders:[]},{reminders:{overrides:[]}},{reminders:{useDefault:false}},{reminders:{useDefault:true,...fourPopups}},
  ...[[1,1],[1,2,3,4,5,6],[-1],[40321],[1.5],['60']].map(xs=>({reminders:{overrides:xs.map(minutes=>({minutes,method:'popup'}))}})),
  ...[{method:'email',minutes:60},{method:'popup',minutes:60,extra:1}].map(x=>({reminders:{overrides:[x]}})),
  {summary:'test',account:'other'},{from:eventTime.to,to:eventTime.from}]){
  assert.equal((await call('calendar_update',{...eventKey,...patch})).isError,true,JSON.stringify(patch))
 }
 assert.equal((await call('calendar_create',{...eventTarget,description:'only notes'})).isError,true)
 const text='--location=not-a-flag\n物品 A\n物品 B'
 const patch=await data('calendar_update',{...eventKey,description:text,reminders:fourPopups})
 assert.deepEqual(patch.args,['primary','fixture','--description='+text,...[1440,180,120,60].map(n=>'--reminder=popup:'+n+'m')])
 const edge={overrides:[0,1,2,3,40320].map(minutes=>({method:'popup',minutes}))}
 assert.equal((await data('calendar_update',{...eventKey,reminders:edge})).args.length,7)
})
test('real gog dry-run behind MCP: create, update, omitted fields, explicit reset vs clear', {skip:!existsSync('/usr/local/bin/gogcli')}, async t=>{
 const {data}=await setup(t,async f=>{
  const wrapper=join(f.dir,'dry-run-only')
  await writeFile(wrapper,'#!/bin/sh\nexec /usr/local/bin/gogcli --dry-run "$@"\n',{mode:0o700})
  return {policy:{...f.policy,gog:wrapper},confirm:async()=>true}
 })
 const notes='Sample\n- A\n- B',extras={description:notes,reminders:fourPopups}
 async function request(name,input){
  const result=await data(name,input);assert.equal(result.dry_run,true)
  return result.request[name==='calendar_update'?'patch':'event']
 }
 const event=await request('calendar_create',{...eventTarget,...eventTime,...extras})
 assert.equal(event.description,notes);assert.deepEqual(event.reminders,{useDefault:false,...fourPopups})
 assert.deepEqual(await request('calendar_update',{...eventKey,...extras}),{description:notes,reminders:event.reminders})
 for(const [input,expected] of [[{summary:'Changed'},{summary:'Changed'}],[{description:''},{description:''}],
   [{reminders:{useDefault:true}},{reminders:{useDefault:true}}]]){
   assert.deepEqual(await request('calendar_update',{...eventKey,...input}),expected)
 }
 for(const [field,key] of [['from','start'],['to','end']]){
  assert.deepEqual(Object.keys(await request('calendar_update',{...eventKey,[field]:eventTime[field]})),[key])
 }
})
test('bound account with only mail search projects that operation, not writes or calendar',async t=>{
 const {call,data}=await setup(t,f=>({policy:{...f.policy,daily:['skill_read','skill_list','gmail_search','google_accounts']}}))
 assert.deepEqual((await data('skill_list')).filter(n=>['mail','calendar'].includes(n)),['mail'])
 for(const skill of ['mail','daily-brief']){
  const r=await call('skill_read',{skill});assert.ok(!r.isError)
  assert.match(r.content[0].text,/gmail_search/);assert.doesNotMatch(r.content[0].text,/gmail_send|calendar_list|gogcli|keyring|auth list/)
 }
})
test('real deterministic CLIs: board, health cache, kitchen, aliases; scoped Google argv',async t=>{
 const {f,data}=await setup(t)
 assert.equal((await data('todo_plan',{date:'2031-04-03'})).user_actions[0].title,f.nonce)
 assert.equal((await data('coros_read',{action:'wellness-trend',days:1})).latest.hrv_ms,42)
 assert.ok(await data('kitchen_read',{action:'inventory list'}))
 assert.deepEqual(await data('google_accounts'),['demo'])
 assert.equal((await data('gmail_search',{account:'demo',query:'label:inbox'})).marker,f.nonce)
 assert.equal((await data('gmail_get',{account:'demo',id:'fixture'})).adapter,'gmail/get')
 assert.deepEqual((await data('gmail_thread',{account:'demo',id:'fixture'})).args,['get','fixture'])
 assert.equal((await data('calendar_list',{account:'demo',from:'2031-04-03',to:'2031-04-04'})).adapter,'calendar/events')
})
test('gog wrapper keeps the synthetic key scoped; unsafe permissions fail before CLI launch',async t=>{
 const root=await mkdtemp(join(tmpdir(),'gog-fixture-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const dir=join(root,'gogcli');await mkdir(dir);const key=join(dir,'keyring-env.zsh')
 await writeFile(key,'export GOG_KEYRING_PASSWORD=synthetic-secret\n',{mode:0o600})
 await writeFile(join(root,'gogcli-test'),'#!/bin/sh\n[ "$GOG_KEYRING_PASSWORD" = synthetic-secret ] && echo scoped\n',{mode:0o700})
 const bin=join(root,'bin');await mkdir(bin);await symlink(join(root,'gogcli-test'),join(bin,'gogcli'))
 const run=()=>execFileSync('bash',['workshop/ops/runtimes/antigravity/gog-service.sh'],{encoding:'utf8',env:{PATH:bin+':/usr/bin:/bin',HOME:root,XDG_CONFIG_HOME:root}})
 assert.equal(run(),'scoped\n');await chmod(key,0o644);assert.throws(run)
})
test('offline wellness refresh never turns missing OAuth into a fresh complete report',async t=>{
 const {data}=await setup(t);const r=await data('coros_wellness_refresh')
 assert.equal(r.remote.status,'failed');assert.equal((await data('coros_read',{action:'wellness-trend'})).report.ready,false)
})
test('confirmed synthetic board and kitchen changes persist through the original CLIs; stale hash rejected',async t=>{
 const {data,call}=await setup(t,()=>({confirm:async()=>true}))
 const plan=await data('todo_plan',{date:'2031-04-03'})
 const task={id:'fixture',title:'Audited change',priority:'P1',priority_reason:'test',status:'active',next_action:'test',owner:'user',waiting_for:null,next_check:null,dependencies:[],source:'fixture',last_verified:'2031-04-03',hard_deadline:null,prepare_by:null}
 assert.equal((await data('todo_update',{expected_hash:plan.source_hash,task})).applied,true)
 assert.equal((await call('todo_update',{expected_hash:plan.source_hash,task})).isError,true)
 await data('kitchen_record',{action:'equipment set',payload:{operation_id:'set-pan',id:'pan',name:'Synthetic pan'}})
 assert.ok((await data('kitchen_read',{action:'equipment list'})).some(x=>x.id==='pan'))
})
test('writes require independent operator grant, including a turn change while awaiting permission',async t=>{
 let verdict=false,epoch='first',count=0
 const {call,data}=await setup(t,()=>({isActive:()=>epoch,confirm:async()=>{count++;if(verdict==='stale'){epoch='next';return true}return verdict}}))
 const mail={account:'demo',to:'nobody@example.invalid',subject:'fixture',body:'nothing was sent'}
 assert.equal((await call('gmail_send',mail)).isError,true)
 verdict='stale';assert.equal((await call('gmail_send',mail)).isError,true)
 verdict=true;assert.equal((await data('gmail_send',mail)).adapter,'gmail/send')
 const event={account:'demo',calendar:'sandbox',summary:'fixture',from:'2031-04-01T12:00:00Z',to:'2031-04-01T13:00:00Z'}
 assert.equal((await data('calendar_create',event)).adapter,'calendar/create');assert.equal((await data('calendar_update',{...event,id:'fixture'})).adapter,'calendar/update')
 assert.equal((await data('calendar_delete',{account:'demo',calendar:'sandbox',id:'fixture'})).adapter,'calendar/delete');assert.equal(count,6)
 epoch=null;assert.equal((await call('google_accounts')).isError,true)
 epoch='extra'
 for(const deny of ['invalid','constructor','allow',{allow:true}]){verdict=deny;assert.equal((await call('gmail_send',mail)).isError,true)}
})
test('one offline upstream does not break local skills or expose disallowed tools',async t=>{
 const {c,data}=await setup(t,f=>({policy:{...f.policy,sources:[{type:'http',url:'http://127.0.0.1:1/mcp',read:['kb_search']}]}}))
 const l=await c.listTools();assert.equal(l._meta.unavailable_sources,1);assert.ok(!l.tools.some(x=>x.name==='kb_search'))
 assert.deepEqual(await data('google_accounts'),['demo'])
})
test('no-KB host filters the inherited policy, not other channels or tools',async t=>{
 const config=await mkdtemp(join(tmpdir(),'policy-opt-')),dir=join(config,'antigravity-tools'),cwd=join(config,'work')
 t.after(()=>rm(config,{recursive:true,force:true}))
 await mkdir(dir,{mode:0o700});await mkdir(cwd)
 const raw={version:1,skills:['kb','mail'],daily:['skill_list'],unattended:['kb_search','list_channels'],
  sources:[{type:'http',url:'http://127.0.0.1:7777/mcp',read:['kb_search']},
   {type:'http',url:'http://127.0.0.1:7711/mcp?name={mate}&mode=tools',read:['list_channels']}]}
 await writeFile(join(dir,'.default.json'),JSON.stringify(raw),{mode:0o600})
 assert.equal((await loadPolicy(config,'alpha',cwd)).sources.length,2)
 await writeFile(join(config,'kb-disabled'),'')
 const p=await loadPolicy(config,'alpha',cwd)
 assert.equal(p.sources.length,1);assert.deepEqual(p.skills,['mail'])
 assert.deepEqual(p.unattended,['list_channels']);assert.equal(parsePolicy(p).daily[0],'skill_list')
})
test('workshop permission defaults inherited, channel URL binds to actual mate, explicit review and invalid overrides win',async t=>{
 const root=await mkdtemp(join(tmpdir(),'policy-default-')),dir=join(root,'antigravity-tools'),work=join(root,'work')
 t.after(()=>rm(root,{recursive:true,force:true}));await mkdir(work);await mkdir(dir,{mode:0o700})
 const defaults={version:1,daily:['todo_update','gmail_send','calendar_create'],sources:[{type:'http',url:'http://127.0.0.1:9877/mcp?name={mate}&mode=tools',confirm:['send_to_channel']}]}
 await writeFile(join(dir,'.default.json'),JSON.stringify(defaults),{mode:0o600})
 for(const mate of ['alpha','beta']){
  const p=await loadPolicy(root,mate,work);assert.equal(p.permissions,'codex')
  assert.equal(new URL(p.sources[0].url).searchParams.get('name'),mate);assert.ok(p.daily.includes('todo_update'))
 }
 const f=join(dir,'alpha.json');await writeFile(f,'{"version":1,"permissions":"review"}',{mode:0o600})
 assert.equal((await loadPolicy(root,'alpha',work)).permissions,'review')
 await writeFile(f,'{"version":1,"permissions":"broken"}');await assert.rejects(loadPolicy(root,'alpha',work))
})
test('unattended reads require the exact official structured tool identity; titles and other mates do not confer grants',async t=>{
 const {g,s}=await setup(t,f=>({policy:{...f.policy,unattended:['todo_plan']}}))
 const req={toolCallId:'call_fixture',name:'mcp_'+s.name+'_todo_plan',kind:'other',title:'fake display'}
 assert.equal(g.autoRead(req),true)
 const write={...req,name:'mcp_'+s.name+'_todo_update'}
 assert.equal(g.gatedWrite(write),true);assert.equal(g.autoRead(write),false)
 for(const change of [{kind:'execute'},{name:'shell',title:write.name},{name:'mcp_other_todo_update'},{toolCallId:'interaction_question'},{name:req.name}])assert.equal(g.gatedWrite({...write,...change}),false)
 for(const spoof of [{name:'run_command',title:req.name},{kind:'execute'},{toolCallId:'interaction_question'},{name:'mcp_other_todo_plan'},{name:'mcp_'+s.name+'_gmail_send'}])assert.equal(g.autoRead({...req,...spoof}),false)
 assert.throws(()=>parsePolicy({version:1,daily:['gmail_send'],unattended:['gmail_send']}))
})
test('daily public bridge requires a brief, structured identity, and public inputs; it grants no other permission',async t=>{
 let brief=false
 const {call,g,s}=await setup(t,()=>({isBriefActive:()=>brief}))
 const op={kind:'other',toolCallId:'call_fixture',name:'mcp_'+s.name+'_brief_public_lookup'}
 assert.equal(g.autoRead(op),false)
 assert.match((await call('brief_public_lookup',{section:'news'})).content[0].text,/daily_brief_only/)
 brief=true;assert.equal(g.autoRead(op),true);assert.equal(g.autoRead({...op,name:'mcp_fake_brief_public_lookup'}),false)
 assert.equal(g.autoRead({...op,name:'mcp_'+s.name+'_coros_wellness_refresh'}),false)
 assert.ok((await call('brief_public_lookup',{section:'news',url:'http://localhost'})).isError)
})
test('real gogcli parses read and write command shapes without contacting Google',{skip:!existsSync('/usr/local/bin/gogcli')},()=>{
 for(const pair of [['gmail','get'],['gmail','thread','get'],['gmail','search'],['gmail','send'],['calendar','events'],['calendar','create'],['calendar','update'],['calendar','delete']]){
  assert.match(execFileSync('/usr/local/bin/gogcli',[...pair,'--help'],{encoding:'utf8'}),/Usage:/)
 }
})
test('scoped PDF: actual extraction and directory-symlink/parent escape rejection',{skip:!existsSync('/opt/pdf/bin/python')},async t=>{
 const {f,data,call}=await setup(t,f=>({policy:{...f.policy,daily:['document_text'],documents:['samples'],pdfPython:'/opt/pdf/bin/python'}}))
 await mkdir(join(f.cwd,'samples'));const path=join(f.cwd,'samples','x.pdf')
 execFileSync('/opt/pdf/bin/python',['-I','-c',[
 'from pypdf import PdfWriter','from pypdf.generic import *','import sys',
 'w=PdfWriter();p=w.add_blank_page(300,300);font=DictionaryObject({NameObject("/Type"):NameObject("/Font"),NameObject("/Subtype"):NameObject("/Type1"),NameObject("/BaseFont"):NameObject("/Helvetica")})',
 'p[NameObject("/Resources")]=DictionaryObject({NameObject("/Font"):DictionaryObject({NameObject("/F1"):w._add_object(font)})})',
 's=DecodedStreamObject();s.set_data(b"BT /F1 12 Tf 25 25 Td (LAB-PDF-PROOF) Tj ET");p[NameObject("/Contents")]=w._add_object(s);w.write(sys.argv[1])'].join('\n'),path])
 assert.deepEqual((await data('document_text',{path:'samples/x.pdf'})).text,['LAB-PDF-PROOF'])
 await symlink(join(f.cwd,'samples'),join(f.cwd,'samples','alias'))
 for(const p of ['samples/alias/x.pdf','samples/../samples/x.pdf','/samples/x.pdf'])assert.equal((await call('document_text',{path:p})).isError,true)
})
test('installed Linux HK property MCP over stdio: discovery + real offline district lookup',{skip:!existsSync('/opt/hkprop/bin/python')},async t=>{
 const {c,call}=await setup(t,f=>({policy:{...f.policy,sources:[{type:'stdio',command:'/opt/hkprop/bin/python',args:['-I','-m','hkprop_mcp'],confirm:['list_districts']}]},confirm:async()=>true}))
 const names=(await c.listTools()).tools.map(x=>x.name);assert.ok(names.includes('list_districts'));assert.ok(!names.includes('agent_contact'))
 const r=await call('list_districts');assert.ok(!r.isError);assert.match(JSON.stringify(r.content),/Tuen Mun|屯門|tuen.?mun/i)
})
test('real Playwright MCP + isolated Chromium navigate, read synthetic page, no real profile or WAN',{skip:!existsSync('/opt/browser/node_modules/@playwright/mcp/cli.js')},async t=>{
 const page=createServer((_q,r)=>r.end('<html><title>Synthetic</title><h1>LAB-BROWSER-PROOF</h1></html>'))
 await new Promise(ok=>page.listen(0,'127.0.0.1',ok));t.after(()=>page.close())
 const {c,call}=await setup(t,f=>({policy:{...f.policy,sources:[{type:'stdio',command:process.execPath,args:['/opt/browser/node_modules/@playwright/mcp/cli.js','--headless','--isolated','--executable-path','/opt/google/chrome/chrome','--no-sandbox'],confirm:['browser_navigate','browser_snapshot']}]},confirm:async()=>true}))
 const names=(await c.listTools()).tools.map(x=>x.name);assert.ok(names.includes('browser_snapshot'));assert.ok(!names.includes('browser_run_code'))
 assert.ok(!(await call('browser_navigate',{url:'http://127.0.0.1:'+page.address().port})).isError)
 const r=await call('browser_snapshot');assert.ok(!r.isError);assert.match(JSON.stringify(r.content),/LAB-BROWSER-PROOF/)
})
