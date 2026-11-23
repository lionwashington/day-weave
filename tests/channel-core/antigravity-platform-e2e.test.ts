import test from 'node:test'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync,existsSync,symlinkSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import * as tg from '../../channels/telegram/tests/harness.ts'
import * as lk from '../../channels/lark/tests/harness.ts'

for(const kind of ['telegram','lark'] as const)test(kind+' ingress → real ACP host → one platform final, stale unregistration ignored',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'acp-platform-')),work=join(dir,'project'),profile=join(dir,'profile'),state=join(dir,'state')
  const x=process.env.KA_STATE_DIR
  let vendor:any,daemon:any,child:ReturnType<typeof spawn>|undefined,closed:Promise<any>|undefined
  try{
    mkdirSync(work);mkdirSync(join(profile,'.gemini','antigravity-cli'),{recursive:true,mode:0o700})
    const ka=join(dir,'ka'),pol=join(ka,'config/antigravity-tools')
    mkdirSync(pol,{recursive:true,mode:0o700});mkdirSync(join(ka,'kb'),{recursive:true})
    symlinkSync(fileURLToPath(new URL('../../kb/ops',import.meta.url)),join(ka,'kb/ops'))
    writeFileSync(join(pol,'fixture.json'),'{"version":1,"skills":["daily-brief","calendar","mail"],"daily":["todo_plan","skill_read","skill_list"]}',{mode:0o600})
    mkdirSync(join(ka,'kb/skills/daily-brief'),{recursive:true})
    writeFileSync(join(ka,'kb/skills/daily-brief/SKILL.md'),'private operator fixture; never project this string')
    mkdirSync(join(work,'memory/topics'),{recursive:true});writeFileSync(join(work,'memory/topics/todo.md'),'## 当前执行看板\n## 历史状态参考\n')
    writeFileSync(join(profile,'.plan-attested'),'{"class":"Pro","source":"official CLI statusLine.plan_tier"}')
    writeFileSync(join(profile,'.gemini/antigravity-cli/settings.json'),'{"useG1Credits":false}')
    const cli=join(dir,'fake'),peer=fileURLToPath(new URL('../../labs/antigravity-acp/test/fake-acp.mjs',import.meta.url))
    writeFileSync(cli,'#!/bin/sh\nexec "'+process.execPath+'" "'+peer+'" overlap\n',{mode:0o700})
    process.env.KA_STATE_DIR=state
    vendor=kind==='telegram'?await tg.startMockTelegram():await lk.startMockWebhook()
    daemon=kind==='telegram'?await tg.startDaemon({apiRoot:vendor.url}):await lk.startDaemon({webhookUrl:vendor.url,pollIntervalSeconds:0.05,cardKitFail:true})
    const host=fileURLToPath(new URL('../../workshop/ops/runtimes/antigravity/host.mjs',import.meta.url))
    child=spawn(process.execPath,[host,'fixture',work,'--model','gemini-b'],{stdio:'pipe',env:{PATH:process.env.PATH,HOME:dir,KA_HOME:ka,KA_STATE_DIR:state,
      KA_CHANNEL_PORT:new URL(daemon.baseUrl).port,KA_AGY_PROFILE:profile,KA_AGY_BIN:cli}})
    let diagnostic='';child.stderr!.on('data',(b:Buffer)=>{diagnostic=(diagnostic+b).slice(-300)})
    closed=new Promise(ok=>child!.once('close',ok))
    const status=()=>fetch(daemon.baseUrl+'/api/status').then(r=>r.json())
    for(let i=0;i<80;i++){if((await status()).runtime_targets.some((t:any)=>t.name==='fixture'&&t.alive))break;await new Promise(ok=>setTimeout(ok,100))}
    assert.equal((await status()).runtime_targets.find((t:any)=>t.name==='fixture')?.observed_model,'gemini-b',diagnostic)
    await fetch(daemon.baseUrl+'/api/runtimes/antigravity/fixture',{method:'DELETE',headers:{'content-type':'application/json'},body:'{"generation":"00000000-0000-0000-0000-000000000000"}'})
    const text='to fixture: hello'
    if(kind==='telegram')vendor.push({update_id:41,message:{message_id:41,date:Date.now()/1000|0,from:{id:12345},chat:{id:12345},text}})
    else daemon.pushMessages('oc_test',[lk.ownerMsg({mid:'om_acp',text,createTime:'2030-01-01 00:02'})])
    assert.ok(await tg.waitFor(()=>existsSync(join(work,'turn-active')),8000))
    const tools=await tg.connectClient(daemon.baseUrl,'fixture',true)
    const other=await tg.connectClient(daemon.baseUrl,'receiver')
    try{const r=await tools.client.callTool({name:'reply',arguments:{chat_id:kind==='telegram'?'12345':'oc_test',text:'SHOULD-NOT-SEND'}})
      assert.match(JSON.stringify(r.content),/not sent separately/);assert.ok(!vendor.sent().some((m:any)=>m.text.includes('SHOULD-NOT-SEND')))
      await tools.client.callTool({name:'send_to_channel',arguments:{target:'receiver',text:'sandbox peer message'}})
      assert.ok(await tg.waitFor(()=>other.received.some(m=>m.content.includes('sandbox peer message'))))
      assert.equal(other.received.filter(m=>m.content.includes('sandbox peer message')).length,1)
    }finally{await other.close();await tools.close();writeFileSync(join(work,'finish-turn'),'1')}
    const finals=()=>vendor.sent().filter((m:any)=>m.text.includes('first:gemini-b'))
    assert.equal(await tg.waitFor(()=>finals().length>0,10000),true)
    await new Promise(ok=>setTimeout(ok,350));assert.equal(finals().length,1)
    if(kind==='lark')assert.match(daemon.apiCalls(),/cardkit/)
    const active=await status();assert.equal(active.runtime_targets.find((t:any)=>t.name==='fixture').runtime,'antigravity')
    assert.ok(active.channel_numbers.fixture>0)
    // Drive real platform ingress, console review and wall-clock timeout. Only
    // the vendor transport and subscription peer are synthetic.
    let consoleOutput='';child.stdout!.on('data',(b:Buffer)=>{consoleOutput+=b.toString()})
    let seq=42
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
      assert.ok(!visible.join('').includes('PRIVATE-FIXTURE-ARG'))
      if(['timeout','deny','empty','partial'].includes(scenario))assert.match(visible.join(''),/本机 Shell 命令/)
      if(['allow','unrelated','brief'].includes(scenario))assert.doesNotMatch(visible.join(''),/本地控制台|有一步未执行/)
      if(scenario==='partial')assert.match(visible.join(''),/本地控制台已拒绝/)
      if(scenario==='timeout')assert.doesNotMatch(visible.join(''),/已拒绝/)
    }
    await check('brief','BOARD_OK; MAIL_UNAVAILABLE; CALENDAR_UNAVAILABLE')
    await check('deny','本地控制台已拒绝','deny')
    await check('partial','PARTIAL_OK','deny')
    await check('empty','本地控制台已拒绝','deny')
    await check('allow','ALLOW_OK','allow')
    await check('timeout','本地控制台未在时限内确认')
    await check('unrelated','Antigravity request incomplete; not retried')
    assert.deepEqual(readFileSync(join(work,'submissions'),'utf8').trim().split('\n'),['brief','deny','partial','empty','allow','timeout','unrelated'])
  }finally{
    if(child&&child.exitCode===null){child.kill('SIGTERM');await closed}
    await daemon?.stop();await vendor?.close()
    if(x===undefined)delete process.env.KA_STATE_DIR;else process.env.KA_STATE_DIR=x
    rmSync(dir,{recursive:true,force:true})
  }
})
