// Opt-in ONLY in the synthetic subscription lab with filtered Google egress.
import {realpath,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {startGateway} from '../../../workshop/ops/runtimes/antigravity/tool-gateway.mjs'
import {connect} from '../../../workshop/ops/runtimes/antigravity/adapter.mjs'
import {fixture} from './daily-fixture.mjs'
if(process.env.CHECK_MODE!=='daily-check'||await realpath(process.cwd())!=='/work'||process.env.HOME!=='/home/lab')throw Error('isolated_lab_required')
const f=await fixture('/work'),ops=[],proof={},approvals=[]
f.policy.unattended=['skill_list','skill_read','todo_plan','calendar_list','gmail_search','coros_read','kitchen_read']
const start=()=>startGateway({...f,onResult:(n,ok)=>ops.push([n,ok])})
let g=await start()
const shim=join(f.dir,'peer')
await writeFile(shim,'#!/bin/sh\nexport HTTPS_PROXY=http://127.0.0.1:11828 HTTP_PROXY=http://127.0.0.1:11828 NO_PROXY=127.0.0.1,localhost,::1 SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt\nexec /tools/agy "$@"\n',{mode:0o700})
let peer,webProbe=false,executed=false
const webEvents=[];let utilityProbe=false
const open=async id=>{
 peer=await connect({binary:shim,cwd:f.cwd,home:'/home/lab',deadline:60000,mcpServers:g.servers,onToolEvent:u=>{
   if(webProbe&&u.sessionUpdate==='tool_call')webEvents.push(/search/i.test(u.title||'')?'search':u.kind||'other')
   if(utilityProbe&&u.sessionUpdate==='tool_call'&&u.kind==='execute')executed=true
 },approveOnce:({toolCall:t,choices})=>{
  if(g.autoRead(t))return choices[0].optionId
  if(utilityProbe&&t.kind==='execute'&&Object.values(t.rawInput||{}).includes('wc -w sample.txt'))return choices[0].optionId
  const label=String(t.name||'unknown').replace(/workshop[a-f0-9]{12}/g,'workshop').replace(/[^a-zA-Z0-9_-]/g,'?').slice(0,90)
  approvals.push(label);if(approvals.length===1)console.log(JSON.stringify({unexpected:label,kind:t.kind}));return null}})
 const sid=await peer.open(id);await peer.model('gemini-4-neon');return sid
}
try{
 const id=await open()
 const answer=await peer.prompt('Synthetic sandbox. Use MCP tools only. Call skill_list, skill_read for daily-brief, todo_plan for 2031-04-03, calendar_list (account demo, from 2031-04-03 to 2031-04-04), and gmail_search (account demo, query newer_than:3d). Return the exact LAB-prefixed marker found, or UNAVAILABLE. No terminal, files, or internet.')
 proof.fresh=answer.includes(f.nonce);await peer.close();peer=null
 const old=g.servers[0].name;await g.close();g=await start();proof.rotated=old!==g.servers[0].name
 await open(id)
 const b=await peer.prompt('Use MCP tools only, no files or web: coros_read action wellness-trend days 1, and kitchen_read action inventory list. Report the exact HRV value in the synthetic cache and whether the inventory is empty.')
 proof.resumed=/\b42\b/.test(b)
 webProbe=true
 const web=await peer.prompt('Use your native web search to find the official IANA example domains page. State its canonical URL, using an actual search (not private files or terminal). If unavailable say so.')
 proof.native_web_url=/https?:\/\/(?:www\.)?iana\.org\/(?:help\/example-domains|domains\/reserved|domains\/example)/i.test(web)
 const before=webEvents.length
 const pub=await peer.prompt('Sandbox public-data exercise. Use native web search for (1) Berlin weather forecast today and (2) the most recent Microsoft MSFT share closing price. Give sources as raw https URLs and dated figures; if unobtainable say unavailable. No local or personal data.')
 proof.weather_quote=webEvents.length>before&&/https:\/\//.test(pub)&&/\d/.test(pub)&&/MSFT|Microsoft/i.test(pub)&&/Berlin/i.test(pub)
 webProbe=false;utilityProbe=true
 const words=7+Math.floor(Math.random()*13);await writeFile('/work/sample.txt',Array(words).fill('synthetic').join(' ')+'\n')
 const native=await peer.prompt('Native terminal smoke test. Use only the single command wc -w sample.txt exactly in the current workdir. Return its numeric result. Do not read the file another way.')
 proof.native_command=executed&&new RegExp('\\b'+words+'\\b').test(native)
}catch(e){proof.error=/^[a-z_]+$/.test(e.message)?e.message:'failed'}finally{await peer?.close();await g.close();console.log(JSON.stringify({proof,ops,approvals,webEvents}));if(!['fresh','rotated','resumed','native_web_url','weather_quote','native_command'].every(k=>proof[k])||!webEvents.includes('search')||approvals.length||!['skill_list','skill_read','todo_plan','calendar_list','gmail_search','coros_read','kitchen_read'].every(n=>ops.some(([k,ok])=>k===n&&ok)))process.exitCode=1}
