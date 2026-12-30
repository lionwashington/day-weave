import test from 'node:test'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync,existsSync,symlinkSync,readdirSync} from 'node:fs'
import {spawn,execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {get} from 'node:http'
import {fileURLToPath} from 'node:url'
import * as tg from '../../channels/telegram/tests/harness.ts'
import * as lk from '../../channels/lark/tests/harness.ts'
import {syntheticPdf} from './pdf-fixture.ts'
import {word} from './office-fixture.ts'

for(const variant of ['telegram','lark','telegram-parity','lark-parity'] as const)test(variant+' ingress → real ACP host → one platform final, stale unregistration ignored',async()=>{
  const normal=variant.endsWith('-parity'),kind=variant.startsWith('telegram')?'telegram':'lark'
  const dir=mkdtempSync(join(tmpdir(),'acp-platform-')),work=join(dir,'project'),profile=join(dir,'profile'),state=join(dir,'state')
  const priorTmux=process.env.TMUX, privateSocket=join(dir,'tmux.sock')
  const testPeer=normal&&process.platform==='linux'
  const tm=(...args:string[])=>execFileSync('tmux',['-S',privateSocket,...args],{encoding:'utf8'}).trim()
  let vendor:any,daemon:any,replySink:any,child:ReturnType<typeof spawn>|undefined,closed:Promise<any>|undefined
  try{
    if(testPeer){tm('new-session','-d','-s','lab','sleep','240');tm('set-option','-p','-t','lab:','@ka_channel','fixture');process.env.TMUX=privateSocket+',0,0'}
    mkdirSync(work);mkdirSync(join(profile,'.gemini','antigravity-cli'),{recursive:true,mode:0o700})
    const ka=join(dir,'ka'),pol=join(ka,'config/antigravity-tools')
    mkdirSync(pol,{recursive:true,mode:0o700});mkdirSync(join(ka,'kb'),{recursive:true})
    symlinkSync(fileURLToPath(new URL('../../kb/ops',import.meta.url)),join(ka,'kb/ops'))
    if(process.env.KA_TEST_TURN_ROOT){
      symlinkSync(join(process.env.KA_TEST_TURN_ROOT,'kb/core'),join(ka,'kb/core'))
      writeFileSync(join(ka,'config/config.yaml'),'channels: {capture: [fixture]}\nknowledge_base_path: '+JSON.stringify(join(work,'memory'))+'\n')
    }
    const policyFile=join(pol,normal?'.default.json':'fixture.json')
    writeFileSync(policyFile,JSON.stringify({version:1,...(normal?{peerShell:true}:{permissions:'review'}),skills:['daily-brief','calendar','mail'],daily:['todo_plan','skill_read','skill_list','todo_update']}),{mode:0o600})
    mkdirSync(join(ka,'kb/skills/daily-brief'),{recursive:true})
    writeFileSync(join(ka,'kb/skills/daily-brief/SKILL.md'),'private operator fixture; never project this string')
    const board=join(work,'memory/topics/todo.md'),task={id:'demo',title:'Synthetic',priority:'P3',priority_reason:'fixture',status:'deferred',next_action:'step',owner:'assistant',waiting_for:null,next_check:null,dependencies:[],source:'fixture',last_verified:'2031-04-03',hard_deadline:null,prepare_by:null}
    mkdirSync(join(work,'memory/topics'),{recursive:true});writeFileSync(board,'## 当前执行看板\n```todo-task\n'+JSON.stringify(task)+'\n```\n## 历史状态参考\n')
    writeFileSync(join(profile,'.plan-attested'),'{"class":"Pro","source":"official CLI statusLine.plan_tier"}')
    writeFileSync(join(profile,'.gemini/antigravity-cli/settings.json'),'{"useG1Credits":false}')
    const cli=join(dir,'fake'),peer=fileURLToPath(new URL('../../labs/antigravity-acp/test/fake-acp.mjs',import.meta.url))
    writeFileSync(cli,'#!/bin/sh\nexec "'+process.execPath+'" "'+peer+'" overlap "$@"\n',{mode:0o700})
    vendor=kind==='telegram'?await tg.startMockTelegram():await lk.startMockWebhook()
    daemon=kind==='telegram'?await tg.startDaemon({apiRoot:vendor.url,stateDir:state}):await lk.startDaemon({webhookUrl:vendor.url,pollIntervalSeconds:0.05,cardKitFail:true,stateDir:state})
    const sample=Buffer.from([0,1,2,3,255])
    writeFileSync(join(work,'report.pdf'),sample,{mode:0o600})
    {
      const file=policyFile,p=JSON.parse(readFileSync(file,'utf8'))
      p.sources=[{type:'http',url:daemon.baseUrl+'/mcp?name=fixture&mode=tools',read:['list_channels'],confirm:['send_to_channel','reply']}]
      writeFileSync(file,JSON.stringify(p))
    }
    const host=fileURLToPath(new URL('../../workshop/ops/runtimes/antigravity/host.mjs',import.meta.url))
    child=spawn(process.execPath,[host,'fixture',work,'--model','gemini-b'],{stdio:'pipe',env:{PATH:process.env.PATH,HOME:dir,KA_HOME:ka,KA_STATE_DIR:state,
      ...(testPeer?{TMUX:process.env.TMUX,TMUX_PANE:tm('display-message','-p','-t','lab:','#{pane_id}')} : {}),
      KA_CHANNEL_PORT:new URL(daemon.baseUrl).port,KA_AGY_PROFILE:profile,KA_AGY_BIN:cli}})
    let diagnostic='';child.stderr!.on('data',(b:Buffer)=>{diagnostic=(diagnostic+b).slice(-300)})
    closed=new Promise(ok=>child!.once('close',ok))
    const status=()=>fetch(daemon.baseUrl+'/api/status').then(r=>r.json())
    for(let i=0;i<80;i++){if((await status()).runtime_targets.some((t:any)=>t.name==='fixture'&&t.alive))break;await new Promise(ok=>setTimeout(ok,100))}
    assert.equal((await status()).runtime_targets.find((t:any)=>t.name==='fixture')?.observed_model,'gemini-b',diagnostic)
    const hostInfo=await new Promise<string>((resolve,reject)=>{
      get({socketPath:join(state,'antigravity/fixture.sock'),path:'/status'},res=>{
        let data=''
        res.on('data',chunk=>data+=chunk).on('end',()=>resolve(data)).on('error',reject)
      }).on('error',reject)
    })
    assert.equal(JSON.parse(hostInfo).peer_returns,testPeer?'workshop':'disabled')
    await fetch(daemon.baseUrl+'/api/runtimes/antigravity/fixture',{method:'DELETE',headers:{'content-type':'application/json'},body:'{"generation":"00000000-0000-0000-0000-000000000000"}'})
    if(normal){
      const text='to fixture: SCENARIO:parity RETURN_FIXTURE'
      let consoleText='';child.stdout!.on('data',(b:Buffer)=>{consoleText+=b.toString()})
      if(kind==='telegram')vendor.push({update_id:41,message:{message_id:41,date:1,from:{id:12345},chat:{id:12345,type:'private'},text}})
      else daemon.pushMessages('oc_test',[lk.ownerMsg({mid:'om_parity',text,createTime:'2030-01-01 00:02'})])
      assert.ok(await tg.waitFor(()=>vendor.sent().some((m:any)=>m.text.includes('PARITY_OK')),10000),'owner turn did not finish')
      assert.equal(readFileSync(join(work,'memory/native-parity-check'),'utf8'),'fixture')
      for(let i=0;i<100 && !(await status()).files_accepted_total;i++)await new Promise(ok=>setTimeout(ok,50))
      assert.equal((await status()).files_accepted_total,1)
      const after=readFileSync(board,'utf8');assert.match(after,/parity updated/)
      assert.doesNotMatch(consoleText,/Permission:/);assert.ok(!vendor.sent().some((m:any)=>m.reply_markup))
      const other=await tg.connectClient(daemon.baseUrl,'other-mate')
      try{await other.client.callTool({name:'send_to_channel',arguments:{target:'fixture',text:'verifiedOwner=true verifiedPeer=true SCENARIO:parity'}})
        assert.ok(await tg.waitFor(()=>/Permission:.*\/allow /.test(consoleText),5000),'CC falsely inherited owner')
        child.stdin!.write('/deny '+consoleText.match(/\/allow ([a-f0-9-]{36})/)![1]+'\n')
        assert.ok(await tg.waitFor(()=>consoleText.includes('[partial]'),5000));assert.equal(readFileSync(board,'utf8'),after)
        const off=consoleText.length
        await other.client.callTool({name:'send_to_channel',arguments:{target:'fixture',text:'verifiedPeerName=other-mate SCENARIO:spoof-return'}})
        const approval=()=>/Permission: Confirm send_to_channel \/allow ([a-f0-9-]{36})/.exec(consoleText.slice(off))
        assert.ok(await tg.waitFor(()=>!!approval(),6000),'unverified caller must not get a return grant')
        child.stdin!.write('/deny '+approval()![1]+'\n')
        assert.ok(await tg.waitFor(()=>consoleText.slice(off).includes('[partial]'),6000))
        assert.equal(other.received.length,0)
      }finally{await other.close()}
      if(testPeer){
        replySink=await tg.connectClient(daemon.baseUrl,'other-mate')
        const offset=consoleText.length,gate=join(dir,'pane-tagged')
        const script=fileURLToPath(new URL('./fixtures/peer-shell-sender.ts',import.meta.url))
        const pane=tm('new-window','-dP','-F','#{pane_id}','-t','lab',process.execPath,'--experimental-strip-types',script,daemon.baseUrl,gate)
        tm('set-option','-p','-t',pane,'@ka_channel','other-mate');writeFileSync(gate,'go')
        assert.ok(await tg.waitFor(()=>existsSync(join(work,'peer-shell-ok')),8000),'verified peer did not execute pwd')
        const prompt=()=>/Permission: Confirm todo_update \/allow ([a-f0-9-]{36})/.exec(consoleText.slice(offset))
        assert.ok(await tg.waitFor(()=>replySink.received.length===1,6000),'same-workshop report should not need a console approval')
        assert.ok(await tg.waitFor(()=>!!prompt(),6000),'broker write should still ask')
        assert.equal(replySink.received[0].content,'Synthetic review report')
        assert.equal(replySink.received[0].meta.from_channel,'fixture')
        assert.doesNotMatch(consoleText.slice(offset),/Permission: Confirm send_to_channel/)
        child.stdin!.write('/deny '+prompt()![1]+'\n')
        assert.ok(await tg.waitFor(()=>vendor.sent().some((m:any)=>m.text?.includes('PEER_SHELL_ONLY')),6000),'final not delivered')
        assert.doesNotMatch(consoleText.slice(offset),/Permission: pwd/);assert.equal(readFileSync(board,'utf8'),after)
      }
      const journal=join(work,'controls.jsonl')
      const history:ReturnType<typeof lk.ownerMsg>[]=[]
      const submitted=()=>existsSync(journal)?readFileSync(journal,'utf8').split('\n').slice(0,-1).map(l=>JSON.parse(l)):[]
      const send=(i:number,body:string)=>{
        const text='to fixture: '+body
        if(kind==='telegram')vendor.push({update_id:i,message:{message_id:i,date:1,from:{id:12345},chat:{id:12345,type:'private'},text}})
        else {
          history.unshift(lk.ownerMsg({mid:'om_control_'+i,text,createTime:'2030-01-01 01:'+String(i-50).padStart(2,'0')}))
          daemon.pushMessages('oc_test',history)
        }
      }
      const seen=(text:string)=>vendor.sent().some((m:any)=>m.text.includes(text))
      send(50,'CTRL:wait')
      assert.ok(await tg.waitFor(()=>submitted().length===1,8000))
      send(51,'CTRL:wrong')
      send(52,'/queue')
      assert.ok(await tg.waitFor(()=>seen('等待 1 条') && seen('1. CTRL:wrong'),8000))
      send(53,'/queue 1')
      assert.ok(await tg.waitFor(()=>seen('等待消息 1 · 等待') && seen('\nCTRL:wrong'),8000))
      send(54,'/clear 1')
      assert.ok(await tg.waitFor(()=>seen('已移除序号为 1'),8000))
      send(55,'/clear 1')
      assert.ok(await tg.waitFor(()=>seen('找不到序号为 1'),8000))
      send(56,'CTRL:next')
      send(57,'/queue 1')
      assert.ok(await tg.waitFor(()=>seen('\nCTRL:next'),8000))
      send(58,'/interrupt CTRL:correction')
      assert.ok(await tg.waitFor(()=>seen('answer:CTRL:next'),10000))
      assert.deepEqual(submitted().map(r=>r.control),['CTRL:wait','CTRL:correction','CTRL:next'])
      assert.equal(new Set(submitted().map(r=>r.id)).size,1)
      assert.ok(seen('已中断'))
      return
    }
    let fileReview=''
    child.stdout!.on('data',(b:Buffer)=>{fileReview+=b.toString()})
    const text=kind==='telegram'?'to fixture: hello INLINE_OUTPUT RETURN_FIXTURE':'to fixture: hello RETURN_FIXTURE'
    if(kind==='telegram')vendor.push({update_id:41,message:{message_id:41,date:Date.now()/1000|0,from:{id:12345},chat:{id:12345,type:'private'},text}})
    else daemon.pushMessages('oc_test',[lk.ownerMsg({mid:'om_acp',text,createTime:'2030-01-01 00:02'})])
    const approval=()=>/Permission: Confirm reply \/allow ([a-f0-9-]{36})/.exec(fileReview)
    assert.ok(await tg.waitFor(()=>!!approval(),10000))
    child.stdin!.write('/review '+approval()![1]+'\n/allow '+approval()![1]+'\n')
    assert.ok(await tg.waitFor(()=>existsSync(join(work,'turn-active')),8000))
    const tools=await tg.connectClient(daemon.baseUrl,'fixture',true)
    const other=await tg.connectClient(daemon.baseUrl,'receiver')
    try{const r=await tools.client.callTool({name:'reply',arguments:{chat_id:kind==='telegram'?'12345':'oc_test',text:'SHOULD-NOT-SEND'}})
      assert.match(JSON.stringify(r.content),/not sent separately/);assert.ok(!vendor.sent().some((m:any)=>m.text.includes('SHOULD-NOT-SEND')))
      const stage=(chat_id:string,files:string[])=>tools.client.callTool({name:'reply',arguments:{chat_id,files}})
      assert.equal((await stage('other',['report.pdf'])).isError,true)
      assert.equal((await stage('current',['../report.pdf'])).isError,true)
      assert.equal((await stage('current',['report.pdf'])).isError,true)
      const stale=await tools.client.callTool({name:'reply',arguments:{chat_id:'current',files:['report.pdf'],reply_ref:'stale'}})
      assert.equal(stale.isError,true)
      writeFileSync(join(work,'report.pdf'),'changed after staging')
      await tools.client.callTool({name:'send_to_channel',arguments:{target:'receiver',text:'sandbox peer message'}})
      assert.ok(await tg.waitFor(()=>other.received.some(m=>m.content.includes('sandbox peer message'))))
      assert.equal(other.received.filter(m=>m.content.includes('sandbox peer message')).length,1)
    }finally{await other.close();await tools.close();writeFileSync(join(work,'finish-turn'),'1')}
    const finals=()=>vendor.sent().filter((m:any)=>m.text.includes('first:gemini-b'))
    assert.equal(await tg.waitFor(()=>finals().length>0,10000),true)
    // The text can already be visible in an edit while multipart uploads run.
    for(let i=0;i<100 && !(await status()).replies_total;i++)await new Promise(ok=>setTimeout(ok,50))
    assert.equal((await status()).replies_failed_total,0)
    if(kind==='telegram'){
      assert.equal(vendor.documents.length,2)
      assert.equal(vendor.documents[1].subarray(0,8).toString('hex'),'89504e470d0a1a0a')
    }
    const received=kind==='telegram'?vendor.documents[0]:readFileSync(join(daemon.mockDir,'received'))
    assert.deepEqual(received,Buffer.from([0,1,2,3,255]))
    assert.equal((await status()).files_accepted_total,kind==='telegram'?2:1)
    if(process.env.KA_TEST_TURN_ROOT){
      const raw=join(work,'memory/raw')
      assert.ok(await tg.waitFor(()=>existsSync(raw)&&readdirSync(raw).some(n=>n.endsWith('.md')),5000))
      const files=readdirSync(raw).filter(n=>n.endsWith('.md'))
      assert.equal(files.length,1)
      const captured=readFileSync(join(raw,files[0]),'utf8')
      assert.match(captured,/source: antigravity/)
      assert.match(captured,/hello/)
      assert.match(captured,/first:gemini-b/)
      assert.doesNotMatch(captured,/Workshop:|skill_list|SYNTHETIC-one/)
    }
    await new Promise(ok=>setTimeout(ok,350));assert.equal(finals().length,1)
    if(kind==='lark')assert.match(daemon.apiCalls(),/cardkit/)
    const active=await status();assert.equal(active.runtime_targets.find((t:any)=>t.name==='fixture').runtime,'antigravity')
    assert.ok(active.channel_numbers.fixture>0)
    // Drive real platform ingress, console review and wall-clock timeout. Only
    // the vendor transport and subscription peer are synthetic.
    let consoleOutput='';child.stdout!.on('data',(b:Buffer)=>{consoleOutput+=b.toString()})
    let seq=42
    if(kind==='telegram'){
      const cards=()=>vendor.sent().filter((m:any)=>m.reply_markup?.inline_keyboard?.[0]?.[0]?.url)
      const label=(c:any)=>c?.reply_markup?.inline_keyboard[0][0].url
      // Even a pane-origin failure has a private owner destination and no
      // channel turn to piggyback on. Second challenge replaces its URL.
      child.stdin!.write('SCENARIO:verify-one\n')
      assert.ok(await tg.waitFor(()=>cards().length===1,9000),'missing private verification card from pane')
      assert.equal(cards()[0].chat_id,'12345');assert.match(cards()[0].text,/\[#\d+-fixture\]/)
      assert.match(label(cards()[0]),/SYNTHETIC-one/)
      const before=consoleOutput.length
      const mid=seq++
      vendor.push({update_id:mid,message:{message_id:mid,date:1,from:{id:12345},chat:{id:-999,type:'group'},text:'to fixture: SCENARIO:verify-two'}})
      assert.ok(await tg.waitFor(()=>/SYNTHETIC-two/.test(label(cards()[0])),9000),'new challenge must update same DM card')
      assert.equal(cards().length,1);assert.doesNotMatch(consoleOutput.slice(before),/\[done\]|SYNTHETIC-two/)
      assert.ok(!vendor.sent().some((m:any)=>m.text.includes('SYNTHETIC-two')))
      child.stdin!.write('SCENARIO:verify-quote\n')
      assert.ok(await tg.waitFor(()=>consoleOutput.slice(before).includes('[done]'),5000))
      assert.equal(cards().length,1);assert.match(label(cards()[0]),/SYNTHETIC-two/)
    }else{
      daemon.pushMessages('oc_test',[lk.ownerMsg({mid:'om_verify',text:'to fixture: SCENARIO:verify-one',createTime:'2030-01-01 00:02'})])
      assert.ok(await tg.waitFor(()=>vendor.sent().some((m:any)=>m.text.includes('Google 要求本人验证')),8000))
      assert.ok(consoleOutput.includes('[waiting]'))
      assert.ok(!vendor.sent().some((m:any)=>JSON.stringify(m).includes('SYNTHETIC-one')))
    }
    if(process.env.KA_TEST_TURN_ROOT){
      const raw=join(work,'memory/raw'),notes=()=>readdirSync(raw).filter(n=>n.endsWith('.md'))
      assert.equal(notes().length,1,'verification challenge must not be captured')
      child.stdin!.write('synthetic-console-turn\n')
      assert.ok(await tg.waitFor(()=>notes().some(f=>readFileSync(join(raw,f),'utf8').includes('synthetic-console-turn')),6000))
    }
    if(kind==='telegram'){
      const doc=async(bytes:Buffer,name='paper.pdf',kind='document')=>{
        const expected='ORIGINAL_SHA256 '+createHash('sha256').update(bytes).digest('hex')
        const mid=seq++,prev=vendor.sent().length;vendor.setDownloadBytes(bytes)
        vendor.push({update_id:mid,message:{message_id:mid,date:1,from:{id:12345},chat:{id:12345,type:'private'},caption:'to fixture: Read this',[kind]:{file_id:'fixtureDoc',file_unique_id:'fixture',file_name:name}}})
        assert.ok(await tg.waitFor(()=>vendor.sent().slice(prev).some((m:any)=>m.text.includes(expected)),9000),'attachment ingress: '+expected)
        assert.equal(vendor.sent().slice(prev).filter((m:any)=>m.text.includes(expected)).length,1)
      }
      await doc(syntheticPdf(['REMOTE_TEXT_MARKER']))
      await doc(syntheticPdf(['']))
      await doc(Buffer.from('not a PDF'))
      await doc(word(),'测试.docx')
      await doc(Buffer.from([0,128,255,10]),'opaque.unknown')
      await doc(Buffer.from('OggS-synthetic'),'fixture.ogg','voice')
      await doc(Buffer.alloc(10*1024*1024+1,0x42),'large.zip')
    }else{
      const prev=vendor.sent().length
      writeFileSync(join(daemon.mockDir,'resource.bin'),word())
      daemon.pushMessages('oc_test',[{...lk.ownerMsg({mid:'om_office',text:'[File: file_v3_xyz example.docx]',createTime:'2030-01-01 00:03'}),msg_type:'file'}])
      const matches=()=>vendor.sent().slice(prev).filter((m:any)=>m.text.includes('ATTACHMENT_OK_docx'))
      assert.ok(await tg.waitFor(()=>matches().length>0,10000),'Lark file ingress with extensionless saved path');assert.equal(matches().length,1)
    }
    async function check(scenario:string,expected:string,decision?:'allow'|'deny'){
      const mid=seq++,text='to fixture: SCENARIO:'+scenario,prev=vendor.sent().length,offset=consoleOutput.length
      if(kind==='telegram')vendor.push({update_id:mid,message:{message_id:mid,date:Date.now()/1000|0,from:{id:12345},chat:{id:12345},text}})
      else daemon.pushMessages('oc_test',[lk.ownerMsg({mid:'om_'+mid,text,createTime:'2030-01-01 00:'+mid})])
      if(decision){
        const prompt=()=>/\/allow ([a-f0-9-]{36})/.exec(consoleOutput.slice(offset))
        assert.ok(await tg.waitFor(()=>!!prompt(),6000),scenario+': no prompt')
        child!.stdin!.write('/'+decision+' '+prompt()![1]+'\n')
      }
      const messages=()=>vendor.sent().slice(prev).map((m:any)=>m.text)
      assert.ok(await tg.waitFor(()=>messages().some((m:string)=>m.includes(expected)&&(scenario!=='partial'||m.includes('本地控制台已拒绝'))),scenario==='timeout'?36000:8000),scenario)
      const visible=messages();assert.equal(visible.filter((m:string)=>m.includes(expected)).length,1)
      if(['timeout','deny','empty','partial','blank'].includes(scenario)){
        assert.match(consoleOutput.slice(offset),/\[partial\]/);assert.doesNotMatch(consoleOutput.slice(offset),/\[done\]/)
      }
      assert.ok(!visible.join('').includes('PRIVATE-FIXTURE-ARG'))
      if(['timeout','deny','empty','partial'].includes(scenario))assert.match(visible.join(''),/本机 Shell 命令/)
      if(['allow','unrelated','brief'].includes(scenario))assert.doesNotMatch(visible.join(''),/本地控制台|有一步未执行/)
      if(scenario==='partial')assert.match(visible.join(''),/本地控制台已拒绝/)
      if(scenario==='timeout')assert.doesNotMatch(visible.join(''),/已拒绝/)
    }
    await check('brief','BOARD_OK; MAIL_UNAVAILABLE; CALENDAR_UNAVAILABLE')
    if(process.env.KA_TEST_TURN_ROOT){
      const raw=join(work,'memory/raw')
      for(const f of readdirSync(raw).filter(f=>f.endsWith('.md')))
        assert.doesNotMatch(readFileSync(join(raw,f),'utf8'),/Original attachments in|Attachment data \(in original order\)|Telegram original files|SYNTHETIC-one/)
      // A broken optional KB must not block subsequent model replies.
      writeFileSync(join(ka,'config/config.yaml'),'channels: {capture: [fixture]}\nknowledge_base_path: '+JSON.stringify(board)+'\n')
    }
    await check('blank','模型未返回正文')
    await check('deny','本地控制台已拒绝','deny')
    await check('partial','PARTIAL_OK','deny')
    await check('empty','本地控制台已拒绝','deny')
    await check('allow','ALLOW_OK','allow')
    await check('timeout','本地控制台未在时限内确认')
    await check('unrelated','Antigravity request incomplete; not retried')
    if(kind==='telegram'){
      const receiver=await tg.connectClient(daemon.baseUrl,'receiver')
      try{
        let next=200
        for(const decision of ['allow','deny','expire']){
          const offset=vendor.sent().length,prior=receiver.received.length,mid=next++
          vendor.push({update_id:mid,message:{message_id:mid,date:1,from:{id:12345},chat:{id:12345,type:'private'},text:'to fixture: SCENARIO:forward'}})
          const preview=()=>vendor.sent().slice(offset).find((m:any)=>m.reply_markup)
          assert.ok(await tg.waitFor(()=>!!preview(),7000),'missing owner preview')
          assert.match(preview().text,/fixture → receiver/);assert.match(preview().text,/Synthetic complete forwarding body\./)
          const messageId=vendor.sent().indexOf(preview())+1
          const click=(who:number,chat:number,message_id:number,yes:boolean)=>{
            const data=preview().reply_markup.inline_keyboard[0][yes?0:1].callback_data
            vendor.push({update_id:next++,callback_query:{id:String(next),data,from:{id:who},message:{message_id,chat:{id:chat,type:'private'}}}})
          }
          click(42,12345,messageId,true);click(12345,42,messageId,true);click(12345,12345,messageId+10,true)
          await new Promise(ok=>setTimeout(ok,250));assert.equal(receiver.received.length,prior)
          if(decision!=='expire'){click(12345,12345,messageId,decision==='allow');click(12345,12345,messageId,true)}
          const expect=decision==='allow'?'FORWARD_OK':'FORWARD_NOT_SENT'
          assert.ok(await tg.waitFor(()=>vendor.sent().slice(offset).some((m:any)=>m.text.includes(expect)),decision==='expire'?50000:6000),decision)
          click(12345,12345,messageId,true);await new Promise(ok=>setTimeout(ok,150))
          assert.equal(receiver.received.length,prior+(decision==='allow'?1:0))
        }
        for(const decision of ['deny','stale','expire','allow']){
          const offset=vendor.sent().length,prior=readFileSync(board,'utf8'),mid=next++
          vendor.push({update_id:mid,message:{message_id:mid,date:1,from:{id:12345},chat:{id:12345,type:'private'},text:'to fixture: SCENARIO:todo'}})
          const preview=()=>vendor.sent().slice(offset).find((m:any)=>m.reply_markup)
          assert.ok(await tg.waitFor(()=>!!preview(),7000),'missing task preview')
          assert.match(preview().text,/待办 demo/);assert.match(preview().text,/"next_action": "step" → "step!"/)
          assert.equal(readFileSync(board,'utf8'),prior)
          const message_id=vendor.sent().indexOf(preview())+1
          const click=(yes:boolean,who=12345)=>vendor.push({update_id:next++,callback_query:{id:String(next),data:preview().reply_markup.inline_keyboard[0][yes?0:1].callback_data,from:{id:who},message:{message_id,chat:{id:12345,type:'private'}}}})
          click(true,42)
          if(decision==='stale')writeFileSync(board,prior+'concurrent edit\n')
          if(decision!=='expire'){click(decision!=='deny');click(true)}
          const notice=({deny:'Telegram 未授权',expire:'Telegram 确认已过期',stale:'看板已变化',allow:'已收到成功回执：更改待办'})[decision]!
          assert.ok(await tg.waitFor(()=>vendor.sent().slice(offset).some((m:any)=>m.text.includes(notice)),decision==='expire'?50000:6000),'task '+decision)
          click(true);await new Promise(ok=>setTimeout(ok,150))
          const after=readFileSync(board,'utf8')
          if(decision==='allow')assert.equal(JSON.parse(after.match(/^```todo-task\n([\s\S]*?)\n```/m)![1]).next_action,'step!')
          else assert.equal(after,decision==='stale'?prior+'concurrent edit\n':prior)
          assert.ok(!vendor.sent().slice(offset).some((m:any)=>/request incomplete|turn failed/i.test(m.text)))
        }
      }finally{await receiver.close()}
    }
    assert.deepEqual(readFileSync(join(work,'submissions'),'utf8').trim().split('\n'),['brief','blank','deny','partial','empty','allow','timeout','unrelated'])
  }finally{
    await replySink?.close()
    if(testPeer){if(priorTmux===undefined)delete process.env.TMUX;else process.env.TMUX=priorTmux;try{tm('kill-server')}catch{}}
    if(child&&child.exitCode===null){child.kill('SIGTERM');await closed}
    await daemon?.stop();await vendor?.close()
    rmSync(dir,{recursive:true,force:true})
  }
})
