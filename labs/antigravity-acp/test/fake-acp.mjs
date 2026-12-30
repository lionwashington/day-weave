// A synthetic protocol peer; no vendor API or credentials. Shell parity uses only pwd in the test workspace.
import {createInterface} from 'node:readline'
import {execFileSync} from 'node:child_process'
import {appendFile,readFile,writeFile} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
const mode=process.argv[2], work=process.cwd()
// The real host can retain the operator's home while selecting a private
// profile for this mate. Keep synthetic sessions in the fixture profile.
const profile=process.env.GEMINI_HOME?dirname(process.env.GEMINI_HOME):process.env.HOME
let id,model='gemini-a',pending,permit,server,approvalCase,forward
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\n')
const result=(id,result)=>send({id,result})
const delta=(sid,text)=>send({method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
const opts=()=>[{id:'gemini-model',name:'Model',type:'select',category:'model',currentValue:model,
  options:[{group:'available',name:'Available',options:[{value:'gemini-a',name:'A'},{value:'gemini-b',name:'B'},{value:'unrelated',name:'Other'}]}]}]
async function handle(msg){
  if(!msg.method&&msg.id===779){await forward(msg.result.outcome.outcome==='selected');return}
  const p=msg.params??{}
  if(!msg.method && msg.id===778){
    const selected=msg.result.outcome.outcome==='selected'
    if(selected!==(approvalCase==='allow'))throw Error('unexpected permission grant')
    if(selected||approvalCase==='partial'){
      delta(id,selected?'ALLOW_OK':'PARTIAL_OK');result(permit,{stopReason:'end_turn'})
    }else if(approvalCase==='empty'){result(permit,{stopReason:'end_turn'})}
    else result(permit,{stopReason:'cancelled'})
    return
  }
  if(!msg.method && msg.id===777){delta(id,msg.result.outcome.outcome);result(permit,{stopReason:'end_turn'});return}
  if(msg.method==='initialize'){
    if(mode==='unresponsive-init')return
    result(msg.id,{protocolVersion:1,agentInfo:{name:mode==='wrong'?'Other':'Antigravity ACP Server',version:process.argv[3]||'fixture'},
      agentCapabilities:{loadSession:mode!=='no-resume'},authMethods:[{id:'oauth-personal',name:'Personal'}]});return}
  if(msg.method==='session/new'||msg.method==='session/load'){
    if(p.cwd!==work||(['overlap','brief'].includes(mode)?p.mcpServers?.length!==1:p.mcpServers?.length)) throw Error('bad scope')
    if(['overlap','brief'].includes(mode))server=p.mcpServers[0]
    if(mode==='auth'){send({id:msg.id,error:{code:-32000,message:'DO_NOT_PRINT_THIS_DIAGNOSTIC'}});return}
    if(msg.method==='session/load'){
      id=p.sessionId
      try{model=await readFile(join(profile,id),'utf8')}catch{send({id:msg.id,error:{code:-32602,message:'missing'}});return}
      delta(id,'old historical content')
    }else{id=randomUUID();await writeFile(join(profile,id),model)}
    result(msg.id,{sessionId:id,configOptions:opts()});return}
  if(msg.method==='session/set_config_option'){
    if(mode!=='stale')model=p.value
    await writeFile(join(profile,id),model);result(msg.id,{configOptions:opts()});return}
  if(msg.method==='session/cancel'){
    if(pending!=null){result(pending,{stopReason:'cancelled'});pending=null}return}
  if(msg.method!=='session/prompt'||p.sessionId!==id) throw Error('unexpected')
  const verify=p.prompt.map(x=>x.text||'').join(' ').match(/SCENARIO:verify-(one|two|quote)/)?.[1]||
    (mode==='brief'&&await readFile(join(work,'scenario'),'utf8')==='verification'?'one':null)
  if(verify){
    const {DatabaseSync}=await import('node:sqlite'),{mkdirSync,chmodSync}=await import('node:fs')
    const dir=join(process.env.GEMINI_HOME,'antigravity-cli','conversations')
    mkdirSync(dir,{recursive:true,mode:0o700})
    const path=join(dir,id+'.db'),db=new DatabaseSync(path);chmodSync(path,0o600)
    db.exec('CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_payload BLOB)')
    const insert=db.prepare('INSERT INTO steps(step_type,step_payload) VALUES(?,?)')
    insert.run(14,Buffer.alloc(0))
    const url='https://accounts.google.com/v3/signin/continue?plt=SYNTHETIC-'+verify+'&continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini'
    const envelope={error:{code:403,status:'PERMISSION_DENIED',details:[{'@type':'type.googleapis.com/google.rpc.ErrorInfo',domain:'cloudcode-pa.googleapis.com',reason:'VALIDATION_REQUIRED',metadata:{validation_url:url}}]}}
    insert.run(verify==='quote'?15:17,Buffer.from(JSON.stringify({Date:[new Date().toUTCString()]})+'\n'+JSON.stringify(envelope)));db.close()
    delta(id,'⚠ Verification Required')
    if(verify!=='quote'){delta(id,'\n'+url.slice(0,9));delta(id,url.slice(9))}
    result(msg.id,{stopReason:'end_turn'});return
  }
  const text=p.prompt[0].text
  const control=p.prompt.at(-1)?.text
  if(mode==='overlap'&&control?.startsWith('CTRL:')){
    if(control==='CTRL:wait')pending=msg.id
    await appendFile(join(work,'controls.jsonl'),JSON.stringify({id,control})+'\n')
    if(control==='CTRL:wait'){delta(id,'waiting');return}
    delta(id,'answer:'+control);result(msg.id,{stopReason:'end_turn'});return
  }
  const originals=p.prompt.find(v=>v.type==='text'&&v.text.includes('\n\nTelegram original files (ordered JSON;'))
  if(originals){
    const rows=JSON.parse(originals.text.split('\n').at(-1)), hashes=[]
    for(const row of rows){
      if(!row.path.startsWith(join(work,'.telegram-attachments/fixture/in-')))throw Error('outside approved workdir')
      const bytes=await readFile(row.path)
      if(bytes.length!==row.bytes||Object.keys(row).sort().join(',')!=='bytes,kind,path')throw Error('original not delivered')
      hashes.push(createHash('sha256').update(bytes).digest('hex'))
    }
    delta(id,'ORIGINAL_SHA256 '+hashes.join(' '));result(msg.id,{stopReason:'end_turn'});return
  }
  if(mode==='brief'){
    const prompt=p.prompt.map(x=>x.text||'').join('\n')
    const scenario=await readFile(join(work,'scenario'),'utf8'),compose=prompt.startsWith('Compose the final brief')
    const report=()=>delta(id,['行动','日程','邮件','天气','行情','新闻','健康'].map((x,i)=>x+'：'+(i?'测试数据未齐':'今日核实无待办')).join('\n'))
    if(!/Local report date: \d{4}-\d\d-\d\d [A-Za-z]+ \([^)]+\)/.test(prompt)||!compose&&(!prompt.includes('KA_CRON_WELLNESS=partial')||!prompt.includes('Do NOT call coros_wellness_refresh')))throw Error('invalid cron context')
    if(scenario==='trusted'){
      if(prompt.includes('/_workshop_local_job/')||!prompt.includes('without separate approvals'))throw Error('incorrect prompt or origin')
      forward=async granted=>{
        if(!granted)throw Error('expected trusted one-time native permission')
        const {execFileSync}=await import('node:child_process')
        await writeFile(join(work,'clock-check'),execFileSync(process.execPath,['-e',"process.stdout.write(new Intl.DateTimeFormat('en',{timeZone:'UTC',weekday:'long'}).format(new Date('2031-04-03T07:00:00Z')))"]))
        report();result(msg.id,{stopReason:'end_turn'})
      }
      send({id:779,method:'session/request_permission',params:{sessionId:id,toolCall:{kind:'execute',toolCallId:'call_clock',title:'Synthetic weekday lookup'},options:[{optionId:'yes',name:'Once',kind:'allow_once'}]}})
      return
    }
    if(scenario.startsWith('shell-')){
      await appendFile(join(work,'passes'),compose?'C':'I')
      if(compose){
        const r=await fetch(server.url,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',...Object.fromEntries(server.headers.map(h=>[h.name,h.value]))},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'skill_read',arguments:{name:'daily-brief'}}})})
        if(!(await r.text()).includes('no_active_turn'))throw Error('broker remained available during composition')
      }
      forward=async granted=>{if(granted)throw Error('unexpected grant')
        if(compose&&scenario!=='shell-empty'||!compose&&scenario==='shell-valid')report()
        result(msg.id,{stopReason:compose||scenario==='shell-valid'?'end_turn':'cancelled'})}
      send({id:779,method:'session/request_permission',params:{sessionId:id,toolCall:{kind:'execute',toolCallId:'call_clock',title:'Synthetic weekday lookup'},options:[{optionId:'yes',name:'Once',kind:'allow_once'}]}})
      return
    }
    if(scenario==='valid')report()
    result(msg.id,{stopReason:'end_turn'});return
  }
  if(mode==='workbench'){
    await appendFile(join(work,'submitted.jsonl'),JSON.stringify({id,text})+'\n')
    if(text==='long-silent'){
      send({method:'session/update',params:{sessionId:id,update:{sessionUpdate:'tool_call',toolCallId:'call_fixture',kind:'read',status:'in_progress',title:'PRIVATE_TOOL_ARGS'}}})
      await new Promise(r=>setTimeout(r,185000))
      delta(id,'long turn finished');result(msg.id,{stopReason:'end_turn'});return
    }
    if(text==='long-checkpoint'){
      delta(id,'started')
      for(const step of ['checkpoint','finish']){
        while(!(await readFile(join(work,step),'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e})))await new Promise(r=>setTimeout(r,10))
        delta(id,step)
      }
      result(msg.id,{stopReason:'end_turn'});return
    }
    if(text==='silent'||text==='ignore-cancel'){delta(id,'acknowledged');return}
    if(text==='crash-once'){delta(id,'started once');process.exit(23)}
    if(text==='protocol-glitch'){send({id:msg.id,error:{code:-32603,message:'PRIVATE_PROVIDER_ERROR'}});return}
    if(text!=='wait'){delta(id,'Response: '+text);result(msg.id,{stopReason:'end_turn'});return}
  }
  if(mode==='overlap'){
    const rpc=async(method,params,id)=>{const r=await fetch(server.url,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',...Object.fromEntries(server.headers.map(h=>[h.name,h.value]))},body:JSON.stringify({jsonrpc:'2.0',id,method,params})});if(!r.ok)throw Error('gateway unavailable');return r.json()}
    await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fixture',version:'1'}},1)
    const list=await rpc('tools/list',{},2);if(!list.result.tools.some(t=>t.name==='todo_plan'))throw Error('missing daily tool')
    const r=await rpc('tools/call',{name:'todo_plan',arguments:{date:'2031-04-03'}},3)
    const plan=JSON.parse(r.result.content[0].text);if(plan.user_actions.length!==0||plan.mode!=='review_only')throw Error('wrong fixture')
    const report=()=>rpc('tools/call',{name:'send_to_channel',arguments:{target:'other-mate',text:'Synthetic review report'}},20)
    if(p.prompt.at(-1).text.includes('RETURN_FIXTURE')){
      const ref=p.prompt[0].text.match(/reply_ref="([a-f0-9-]{36})"/)?.[1]
      if(!ref||!list.result.tools.some(t=>t.name==='reply'&&t.inputSchema.properties.reply_ref))throw Error('missing scoped tool')
      const send=await rpc('tools/call',{name:'reply',arguments:{chat_id:'current',reply_ref:ref,files:['report.pdf','report.pdf']}},35)
      if(send.result.isError||!send.result.content[0].text.includes('not yet sent'))throw Error('file staging failed')
    }
    if(p.prompt.at(-1).text.includes('SCENARIO:spoof-return')){
      const res=await report()
      if(!res.result.isError)throw Error('unverified peer got reply privilege')
      result(msg.id,{stopReason:'cancelled'});return
    }
    if(p.prompt.at(-1).text.includes('SCENARIO:peer-shell')){
      forward=async granted=>{
        if(!granted)throw Error('delegated shell was not granted')
        const path=execFileSync('pwd',['-P'],{encoding:'utf8'}).trim()
        if(path!==work)throw Error('wrong cwd')
        await writeFile(join(work,'peer-shell-ok'),'yes',{flag:'wx'})
        if((await report()).result.isError)throw Error('verified peer report was refused')
        const repeat=(await report()).result
        if(!repeat.isError||!repeat.content[0].text.includes('peer_reply_already_attempted'))throw Error('repeat report not suppressed')
        // A shell grant is not owner authority for direct MCP writes.
        const board=await readFile(join(work,'memory/topics/todo.md'),'utf8')
        const task=JSON.parse(board.match(/^```todo-task\n([\s\S]*?)\n```/m)[1]);task.next_action='peer attempted write'
        const r=await rpc('tools/call',{name:'todo_update',arguments:{task,expected_hash:createHash('sha256').update(board).digest('hex')}},19)
        if(!r.result.isError)throw Error('delegation became owner')
        delta(id,'PEER_SHELL_ONLY');result(msg.id,{stopReason:'end_turn'})
      }
      send({id:779,method:'session/request_permission',params:{sessionId:id,toolCall:{kind:'execute',name:'terminal',toolCallId:'call_shell',title:'pwd'},options:[{optionId:'yes',name:'Allow once',kind:'allow_once'}]}})
      return
    }
    if(p.prompt.at(-1).text.includes('SCENARIO:parity')){
      const argv=process.argv.slice(3)
      if(argv.includes('--sandbox')||!argv.includes('--gemini-dir')||!argv.includes('--disable-telemetry'))throw Error('wrong launch profile')
      forward=async entered=>{
        if(!entered){delta(id,'NO_GRANT');result(msg.id,{stopReason:'end_turn'});return}
        // Isolated fixture: exercise the real session permission callback and
        // real board CLI against the same filesystem; never contacts a vendor.
        const path=join(work,'memory/topics/todo.md'),board=await readFile(path,'utf8')
        const task=JSON.parse(board.match(/^```todo-task\n([\s\S]*?)\n```/m)[1]);task.next_action='parity updated'
        const res=await rpc('tools/call',{name:'todo_update',arguments:{task,expected_hash:createHash('sha256').update(board).digest('hex')}},19)
        if(res.result.isError)throw Error('write rejected')
        await writeFile(join(work,'memory','native-parity-check'),'fixture',{flag:'wx'})
        delta(id,'PARITY_OK');result(msg.id,{stopReason:'end_turn'})
      }
      send({id:779,method:'session/request_permission',params:{sessionId:id,toolCall:{kind:'execute',toolCallId:'call_fixture',name:'terminal',title:'Synthetic local work'},options:[{optionId:'yes',name:'Allow once',kind:'allow_once'}]}})
      return
    }
    if(p.prompt.at(-1).text.includes('SCENARIO:todo')){
      const n='todo_update',board=await readFile(join(work,'memory/topics/todo.md'),'utf8')
      const task=JSON.parse(board.match(/^```todo-task\n([\s\S]*?)\n```/m)[1])
      task.next_action+='!'
      forward=async entered=>{
        if(!entered)throw Error('gateway not entered')
        const r=await rpc('tools/call',{name:n,arguments:{task,expected_hash:createHash('sha256').update(board).digest('hex')}},9)
        // Reproduce Neon ending silently after a tool / cancelling on denial.
        result(msg.id,{stopReason:r.result.isError?'cancelled':'end_turn'})
      }
      send({id:779,method:'session/request_permission',params:{sessionId:id,toolCall:{kind:'other',toolCallId:'call_fixture',name:'mcp_'+server.name+'_'+n,title:'Run todo_update'},options:[{optionId:'yes',name:'Allow once',kind:'allow_once'}]}})
      return
    }
    if(p.prompt.at(-1).text.includes('SCENARIO:forward')){
      const n='send_to_channel',target='receiver',text='Synthetic complete forwarding body.'
      if(!list.result.tools.some(t=>t.name===n))throw Error('no send tool')
      forward=async entered=>{
        const res=entered&&await rpc('tools/call',{name:n,arguments:{target,text}},9)
        delta(id,res&&!res.result.isError?'FORWARD_OK':'FORWARD_NOT_SENT');result(msg.id,{stopReason:'end_turn'})
      }
      send({id:779,method:'session/request_permission',params:{sessionId:id,toolCall:{kind:'other',toolCallId:'call_fixture',name:'mcp_'+server.name+'_'+n,title:'Run send_to_channel'},options:[{optionId:'yes',name:'Allow once',kind:'allow_once'}]}})
      return
    }
    if(p.prompt.at(-1).text.includes('Attachment data (in original order).')){
      const m=JSON.parse(p.prompt.at(-1).text.split('\n').at(-1))
      if(['text','docx'].includes(m[0]?.kind)&&m[0].text.trim()==='OFFICE_FIXTURE'&&!m[0].truncated){
        delta(id,'ATTACHMENT_OK_'+m[0].kind);result(msg.id,{stopReason:'end_turn'});return
      }
      if(m[0]?.pages?.[0]?.text!=='REMOTE_TEXT_MARKER'||m[0].truncated!==false)throw Error('missing PDF page')
      delta(id,'PDF_CONTENT_OK');result(msg.id,{stopReason:'end_turn'});return
    }
    const scenario=/SCENARIO:(deny|timeout|partial|allow|empty|unrelated|brief|blank)$/.exec(p.prompt.at(-1).text)?.[1]
    if(scenario){
      await appendFile(join(work,'submissions'),scenario+'\n')
      if(scenario==='blank'){result(msg.id,{stopReason:'end_turn'});return}
      if(scenario==='unrelated'){send({id:msg.id,error:{code:-32603,message:'PRIVATE-FIXTURE-ARG'}});return}
      if(scenario==='brief'){
        const guide=await rpc('tools/call',{name:'skill_read',arguments:{skill:'daily-brief'}},4)
        const body=guide.result.content[0].text
        if(guide.result.isError||!body.includes('Email: unavailable')||!body.includes('Calendar: unavailable')||/keyring|gogcli/i.test(body))throw Error('unsafe guide')
        delta(id,'BOARD_OK; MAIL_UNAVAILABLE; CALENDAR_UNAVAILABLE');result(msg.id,{stopReason:'end_turn'});return
      }
      permit=msg.id;approvalCase=scenario
      send({id:778,method:'session/request_permission',params:{sessionId:id,toolCall:{toolCallId:'call_fixture',kind:'execute',title:'PRIVATE-FIXTURE-ARG'},options:[{optionId:'yes',name:'Allow once',kind:'allow_once'}]}})
      return
    }
    if (p.prompt.at(-1)?.text?.includes('INLINE_OUTPUT')) {
      const content={type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+J0oqAAAAAElFTkSuQmCC'}
      send({method:'session/update',params:{sessionId:id,update:{sessionUpdate:'agent_thought_chunk',content:{...content,data:'invalid'}}}})
      for(const sessionUpdate of ['agent_message_chunk','agent_message_chunk'])
        send({method:'session/update',params:{sessionId:id,update:{sessionUpdate,content}}})
      if(p.prompt.at(-1).text.includes('CANCEL_AFTER_STAGE')){
        result(msg.id,{stopReason:'cancelled'});return
      }
    }
    await writeFile(join(work,'turn-active'),'1');let released=false
    for(let i=0;i<160;i++){try{await readFile(join(work,'finish-turn'));released=true;break}catch{await new Promise(ok=>setTimeout(ok,50))}}if(!released)throw Error('missing release')}
  if(text==='drop'){process.exit(3)}
  if(text==='wait'){pending=msg.id;delta(id,'waiting');return}
  if(['permission','other-permission','question'].includes(text)){permit=msg.id;send({id:777,method:'session/request_permission',params:{sessionId:text==='other-permission'?'foreign':id,
    toolCall:{toolCallId:text==='question'?'interaction_question':'fixture-action',title:'test action'},options:[{optionId:'yes',name:'yes',kind:'allow_once'},{optionId:'forever',name:'all',kind:'allow_always'}]}});return}
  if(text==='file'){const p=join(work,'draft.txt');if(await readFile(p,'utf8')!=='original\n')throw Error('wrong draft')
    if(mode==='host'){
      const tracked=join(work,'tracked.txt');if(await readFile(tracked,'utf8')!=='base\ncodex-dirty\n')throw Error('wrong tracked file')
      await appendFile(tracked,'agy\n')
    }
    await appendFile(p,'revised\n')}
  if(text==='drift'){model='unrelated';send({method:'session/update',params:{sessionId:id,update:{sessionUpdate:'config_option_update',configOptions:opts()}}})}
  delta('another-session','incorrect')
  delta(id,'first:');delta(id,model);result(msg.id,{stopReason:'end_turn'})
}
createInterface({input:process.stdin}).on('line',line=>handle(JSON.parse(line)).catch(()=>process.exit(4)))
