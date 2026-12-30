import { localFetch } from '../../../../shared/ops/local-auth.mjs'
import {createServer} from 'node:http'
import {paneConsole,safe} from './pane-console.mjs'
import {realpath,stat,mkdir,readFile,chmod,unlink} from 'node:fs/promises'
import {join,resolve,isAbsolute} from 'node:path'
import {pathToFileURL} from 'node:url'
import {existsSync} from 'node:fs'
import {createHash,randomUUID} from 'node:crypto'
import {connect,withMate} from './adapter.mjs'
import {channelWorkflowRule,normalWorkflowRule} from './workflow-guides.mjs'
import {receipts} from './turn-outcome.mjs'
import {privateLinkFilter} from './verification-url.mjs'
import {conversationStore,nativeSteps,looksLikeChallenge,lookupChallenge} from './verification.mjs'
import {peerReplyGrant} from './peer-reply.mjs'
import {beginWorkflow} from '../../../../shared/ops/workflows/daily-brief.mjs'
import {todoReview} from './todo-review.mjs'
import {localJobs,localBriefEnabled,deliverRef} from './local-cron.mjs'
import {localStatus} from '../../../../shared/ops/workflows/brief-status.mjs'

const [mate,work,...args]=process.argv.slice(2), e=process.env
const name=e.KA_CHANNEL || mate, generation=randomUUID(), envRoot=e.KA_STATE_DIR
const abort=code=>{throw new Error(code)}
if (!/^[a-z0-9_-]{1,64}$/.test(name)||!isAbsolute(envRoot||'')||!isAbsolute(work||'')||
    !isAbsolute(e.KA_AGY_BIN||'')||!isAbsolute(e.KA_AGY_PROFILE||'')||
    !/^\d+$/.test(e.KA_CHANNEL_PORT||'')) abort('invalid_host_configuration')
let requested
for(let i=0;i<args.length;i++){
  if(['-m','--model'].includes(args[i])&&args[i+1]) requested=args[++i]
  else if(args[i].startsWith('--model='))requested=args[i].slice(8)
  else abort('unsupported_native_arguments')
}
const cwd=await realpath(work), home=await realpath(e.KA_AGY_PROFILE), root=join(envRoot,'antigravity')
const socket=join(root,name+'.sock'), endpoint='http://127.0.0.1:'+Number(e.KA_CHANNEL_PORT)+'/api/runtimes/antigravity/'+name
process.umask(0o077)
const json=async path=>JSON.parse(await readFile(path,'utf8'))
let closing=false, peer, server, gateway, timer, busy=false, turnKey, frozen=false, pending, shutdown
const stopped=new Promise(resolve=>shutdown=resolve)
for(const sig of ['SIGTERM','SIGINT','SIGHUP'])process.on(sig,()=>{closing=true;shutdown()})
try {
  const h=await stat(home), cfg=await json(join(home,'.gemini/antigravity-cli/settings.json')), tier=await json(join(home,'.plan-attested'))
  if(h.uid!==process.getuid()||(h.mode&0o077)||cfg.useG1Credits!==false||cfg.modelProvider||cfg.enableAdc||cfg.gcp||
     !['Pro','Ultra'].includes(tier.class)||tier.source!=='official CLI statusLine.plan_tier')abort('subscription_only_preflight_failed')
  await mkdir(root,{recursive:true,mode:0o700})
  await withMate({stateRoot:root,mate:name,cwd},async (saved,bind)=>{
    const ui=paneConsole()
    let activeSource='',started=0,tool='',queue=[],draining=false,cancelled=false,currentJob
    const brief=()=>({source:activeSource||null,elapsed_s:busy?Math.floor((Date.now()-started)/1000):0,tool:busy?tool:null,queued:queue.length})
    let reportApproval, remoteReview, peerReply=null, fileReplyRef, ownerTurn=false,peerShellTurn=false,activeBrief=false,unattendedBrief=false,declinedShell=false,composeOnly=false
    const ask=(title,review,operation)=>new Promise(resolve=>{
      if(closing||!busy||!turnKey){resolve(false);return}
      if(pending){reportApproval?.({outcome:'overlap',operation});resolve(false);return}
      const id=randomUUID()
      // Local operator only; never auto-approve, never display raw shell contents on Channel.
      const label=String(title||'tool').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,200)
      ui.write('Permission: '+safe(label)+' /allow '+id+' or /deny '+id+(review?' (inspect locally: /review '+id+')':''))
      const observe=reportApproval
      const timeout=setTimeout(()=>{if(pending?.id===id)pending.finish(false,'timeout')},25000)
      pending={id,review,seen:!review,finish:(allow,outcome)=>{
        clearTimeout(timeout);pending=null
        if(observe===reportApproval && outcome)observe?.({outcome,operation})
        resolve(allow)
      }}
    })
    const approveOnce=async({choices,toolCall})=>{
      if(!turnKey||closing||composeOnly)return null
      labelTool({...toolCall,sessionUpdate:'tool_call'})
      if(unattendedBrief&&toolCall.kind==='execute'){declinedShell=true;return null}
      const nativeShell=peerShellTurn&&toolCall.kind==='execute'&&!String(toolCall.name||'').startsWith('mcp_')
      return (ownerTurn||nativeShell||gateway.autoRead?.(toolCall)||gateway.gatedWrite?.(toolCall)||await ask(toolCall.title,null,
        toolCall.kind==='execute'?'command':toolCall.kind==='read'?'read':'tool'))?choices[0].optionId:null
    }
    const {loadPolicy,startGateway}=await import('./tool-gateway.mjs')
    const ka=e.KA_HOME||join(process.env.HOME,'.knowledge-assistant')
    const policy=await loadPolicy(e.KA_CONFIG_DIR||join(ka,'config'),name,cwd)
    const permissions=policy?.permissions??'codex'
    const trustedLocalBrief=permissions==='codex'&&policy?.skills.includes('daily-brief')&&
      await localBriefEnabled(e.KA_CONFIG_DIR||join(ka,'config'),name)
    const jobs=localJobs()
    gateway=await startGateway({policy,cwd,ka,home,isActive:()=>busy&&!closing&&!frozen&&!composeOnly&&turnKey,isBriefActive:()=>activeBrief,
      onResult:(operation,ok,write)=>{if(!ok||write)reportApproval?.({operation,outcome:ok?'success':'failed'})},
      confirm:async(tool,args)=>{
        const scope=turnKey,review=remoteReview,observe=reportApproval
        const refuse=outcome=>{if(scope===turnKey)observe?.({operation:tool,outcome});return outcome}
        if(!scope||!busy)return false
        const todo=tool==='todo_update'&&policy?.daily.includes(tool)
        if(pending)return refuse('overlap')
        const preview=todo?await todoReview(cwd,ka,args,{display:!ownerTurn}):args
        if(scope!==turnKey||review!==remoteReview)return refuse('disconnected')
        if(pending)return refuse('overlap')
        if(todo&&preview.outcome)return refuse(preview.outcome)
        // Turn provenance, not prompt content, controls owner authority.
        // Argument/schema checks, optimistic concurrency and no replay still apply.
        // A verified file return is not a blanket grant to send messages,
        // run commands or change the destination. Keep review mode intact.
        if(tool==='reply' && (args?.files!==undefined || args?.reply_ref!==undefined)){
          if(!fileReplyRef || args.reply_ref!==fileReplyRef || args.chat_id!=='current' ||
             !Array.isArray(args.files) || Object.keys(args).some(k=>!['files','chat_id','reply_ref'].includes(k)))return refuse('invalid')
          if(permissions==='codex')return true
        }
        if(ownerTurn)return true
        const claimed=peerReply&&await peerReply.claim(tool,args)
        if(scope!==turnKey||review!==remoteReview)return refuse('disconnected')
        if(pending)return refuse('overlap')
        if(claimed===true)return true
        if(claimed)return refuse(claimed)
        if(review&&(tool==='send_to_channel'||todo&&review.todo)){
          const {target,text}=preview
          if(!todo&&(typeof target!=='string'||!/^[a-z][a-z0-9_-]{0,63}$/.test(target)||target==='all'||target===name||
             typeof text!=='string'||!text.trim()||text.length>3000||/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text)||
             Object.keys(args).some(k=>!['target','text'].includes(k))))return refuse('invalid')
          const granted=await new Promise(resolve=>{
            const id=randomUUID()
            const timer=setTimeout(()=>pending?.id===id&&pending.finish(false,'remote_timeout'),45000)
            pending={id,remote:true,scope,finish:(ok,outcome)=>{
              clearTimeout(timer);pending=null;if(outcome&&scope===turnKey)observe?.({operation:tool,outcome});resolve(ok&&scope===turnKey)
            }}
            review({kind:todo?'review-todo':'review-send',id,target,text})
          })
          if(granted&&todo){
            const fresh=await todoReview(cwd,ka,args)
            if(fresh.target!==target||fresh.text!==text)return refuse('stale')
          }
          return granted&&scope===turnKey
        }
        return ask('Confirm '+tool,todo?preview.target+'\n'+preview.text:JSON.stringify(args),tool)}
    })
    let id=saved,model=requested,recovering,failures=0,retryAt=0,control=false,replace=false,lastToolId=''
    const allowedNames=new Set([...(policy?.daily||[]),...(policy?.sources||[]).flatMap(s=>[...s.read,...s.confirm])])
    const peerReturns=permissions!=='codex'||!allowedNames.has('send_to_channel')||!/^%\d+$/.test(e.TMUX_PANE??'')
      ?'disabled':policy.peerReplies==='workshop'?'workshop':policy.peerReplies[name]?.length?'restricted':'disabled'
    if(policy?.skills.includes('daily-brief')&&policy.daily.includes('skill_read'))allowedNames.add('brief_public_lookup')
    function labelTool(u){
      if(!busy||u.sessionUpdate!=='tool_call')return
      const n=String(u.name||'').replace(/^mcp_workshop[0-9a-f]+_/,'')
      const label=allowedNames.has(n)?n:['read','edit','execute','search','fetch'].includes(u.kind)?u.kind:'tool'
      if(lastToolId===u.toolCallId&&(label===tool||label==='tool'))return
      lastToolId=u.toolCallId;tool=label
      ui.write('[tool] '+tool)
    }
    async function ready(){
      if(closing)abort('closing')
      if(recovering)return recovering
      if(peer?.isAlive()&&!replace)return
      if(Date.now()<retryAt)abort('runtime_recovering')
      recovering=(async()=>{
        const old=peer;peer=undefined;await old?.close()
        let next
        try{
          next=await connect({binary:e.KA_AGY_BIN,cwd,home,permissions,approveOnce,mcpServers:gateway.servers,onToolEvent:labelTool})
          const exact=await next.open(id),selected=await next.model(model)
          if(closing)abort('closing')
          await bind(exact);id=exact;model=selected;peer=next;next=null
          failures=0;retryAt=0;replace=false
          if(old||saved)ui.write('[session] exact session ready: '+model)
        }catch(err){
          await next?.close();failures++;retryAt=Date.now()+Math.min(60000,1000*2**Math.min(failures-1,6))
          if(!closing)ui.write('[session] recovery unavailable; no message replayed. Will retry.')
          throw err
        }
      })()
      try{return await recovering}finally{recovering=undefined}
    }
    try{await ready()}catch(err){if(!saved)throw err}
    let challengeNotice
    const profiles=[home,join(e.KA_CONFIG_DIR||join(ka,'config'),'antigravity-launch/.default/profile')]
    const launcherId=createHash('sha256').update(e.KA_AGY_BIN).digest('hex')
    const profileId=createHash('sha256').update(e.KA_AGY_PROFILE).digest('hex')
    const scoped=process.platform==='linux'&&e.KA_INBOX_SCOPED==='1'
    const store=()=>conversationStore(profiles,id)
    const status=()=>({name,cwd,generation,id,pid:process.pid,permissions,verificationPending:!!challengeNotice&&Date.now()<challengeNotice.expiry,peer_shell:permissions==='codex'&&policy?.peerShell===true,trusted_local_brief:!!trustedLocalBrief,model:peer?.advertisedGemini().current||model,busy:busy||!!queue.length||control,frozen,
      peer_returns:peerReturns,launcherId,profileId,scoped,peerInstance:peer?.instance,peerVersion:peer?.version,
      alive:!!peer?.isAlive()&&!replace&&!closing,recovering:replace||!!recovering||!peer?.isAlive(),turn_timeout_policy:'none',...brief(),...peer?.progressStatus()})
    async function turn(input,emit,review,source,verified=source==='pane',verifiedPeer=false,peerName,captureLength=0,scheduledInput=false,outputImage,replyRef) {
      if(frozen||closing||busy)abort('busy')
      const workflow=beginWorkflow(input,{scheduled:source==='local-cron'||scheduledInput===true,trusted:permissions==='codex'&&verified===true,broker:true})
      busy=true;cancelled=false;activeSource=source;started=Date.now();tool='';lastToolId='';turnKey=randomUUID()
      ui.write('['+source+']'+(ui.show()?' '+(Array.isArray(input)?input.find(x=>x.type==='text')?.text||'[media]':input):' (private)'))
      ownerTurn=permissions==='codex'&&verified===true
      peerShellTurn=permissions==='codex'&&policy?.peerShell===true&&verifiedPeer===true
      const guide='Workshop: '+new Date().toISOString()+' (UTC). Use skill_list/skill_read for enabled workflows. If a tool fails or permission is denied, explain the outcome, answer the remaining parts, and do not retry the write. '+(permissions==='codex'?normalWorkflowRule:channelWorkflowRule)
      peerReply=peerReturns!=='disabled'&&verifiedPeer===true&&source==='channel'&&!scheduledInput&&!workflow&&!verified
        ?await peerReplyGrant({policy,mate:name,caller:peerName}):null
      activeBrief=!!workflow
      unattendedBrief=!!workflow?.unattended
      declinedShell=false;composeOnly=false
      const replyGuide=peerReply?' When the delegating mate requests a report, send it once via send_to_channel to '+peerReply.target+' (maximum 3000 characters). Do not send unsolicited acknowledgements or repeat a send.':''
      fileReplyRef=!workflow&&source==='channel'&&outputImage&&allowedNames.has('reply')&&
        typeof replyRef==='string'&&/^[a-f0-9-]{36}$/.test(replyRef)?replyRef:undefined
      const fileGuide=fileReplyRef?' For requested workspace originals only, call reply(chat_id="current",reply_ref="'+fileReplyRef+'",files=[...]) without text, then finish normally. Never repeat this reference.':''
      const payload=policy||workflow?[{type:'text',text:guide+replyGuide+fileGuide+(workflow?'\n'+workflow.guide:'')},...(workflow?[{type:'text',text:workflow.prompt}]:Array.isArray(input)?input:[{type:'text',text:input}])]:input
      const rec=receipts();let body=''
      let hasImage=false
      reportApproval=({operation,outcome})=>rec.add(operation,outcome);remoteReview=review
      function finish(interrupted=false){
        const r=rec.final(workflow?workflow.finish(body):!interrupted&&hasImage&&!body.trim()?'图片生成结果':body,interrupted)
        ui.end();if(r.suffix&&ui.show())ui.write(r.suffix)
        ui.write((r.partial?'[partial] ':'[done] ')+brief().elapsed_s+'s')
        // A provider can stop after emitting an image or staging files.
        // Preserve the notice, but never let a partial turn commit its outbox.
        return {text:r.text,...(interrupted?{interrupted:true}:{})}
      }
      try {
        await ready();if(cancelled||closing)abort('cancelled')
        // Do not publish an unvalidated draft/receipt as the scheduled brief.
        async function generate(input){
          const path=store(),baseline=path?await nativeSteps(path): -1,since=Date.now()
          if(cancelled||closing)abort('cancelled')
          let problem
          const filter=privateLinkFilter(t=>{body+=t;ui.delta(t);if(!workflow)emit(t)})
          try{await peer.prompt(input,filter.write,!workflow && outputImage ? image=>{
            hasImage=true;outputImage(image)
          }:undefined)}catch(err){problem=err}finally{filter.end()}
          const suspect=looksLikeChallenge(body)
          if(!cancelled&&!closing&&(suspect||problem)){
            const hit=await lookupChallenge(store,baseline,suspect?{since}:{since,until:0})
            if(hit){
              if(hit.url)challengeNotice={url:hit.url,expiry:Date.now()+10*60_000}
              const err=Error('provider_verification_required')
              err.receipt=hit.url?'Google 要求本人验证。请查看对应 mate 的 Telegram 主人私聊按钮（不会发到群聊）。':'Google 要求本人验证；未取得可安全投递的官方链接。'
              throw err
            }
          }
          if(problem)throw problem
        }
        try{await generate(payload)}catch(err){
          // The provider may end a turn after a refused native command.
          // Never recover an operator cancellation or a transport/auth failure.
          if(!unattendedBrief||!declinedShell||cancelled||closing||!['cancelled','incomplete_turn'].includes(err.code))throw err
        }
        if(unattendedBrief&&declinedShell&&!cancelled&&!closing&&!workflow.valid(body)){
          // One composition pass in the same session, NOT a replay of the job.
          // The broker and all ACP permission requests are closed for this pass.
          composeOnly=true;body='';ui.write('[daily brief] composing from collected results')
          await generate(workflow.compose)
        }
        if(cancelled||closing)abort('cancelled')
        if(currentJob)currentJob.finished=true
        const answer=finish()
        // Use only the pre-guide user text. The channel supplies its original
        // length before attaching any file manifests, extracted text or images.
        const user=source==='pane'?input:source==='channel'&&Number.isSafeInteger(captureLength)&&captureLength>0
          ? input[0].text.slice(0,captureLength) : ''
        const module=join(ka,'kb/core/dist/capture-turn-cli.js')
        if(user&&body.trim()&&!looksLikeChallenge(body)&&existsSync(module)){
          try{
            const {recordTurn}=await import(pathToFileURL(module).href)
            await recordTurn({mate:name,source:'antigravity',session:id,turn:turnKey,user,assistant:body})
          }catch{ui.write('[kb] capture failed; check ka kb capture status')}
        }
        return answer
      }catch(err){
        if(cancelled&&currentJob?.requestId&&(err.code==='cancelled'||err.message==='cancelled')){
          ui.end();ui.write('[turn ended] cancelled; not replayed')
          return {interrupted:true,text:'当前任务已中断。'}
        }
        if(err.message==='provider_verification_required'){
          ui.end();ui.write('[waiting] Google 要求本人验证；本轮未完成，未自动重试。')
          throw err
        }
        if(!cancelled&&!closing&&['cancelled','incomplete_turn'].includes(err.code))return finish(true)
        if(['runtime_exited','runtime_stopped','acp_request_failed','authentication_required','model_not_confirmed'].includes(err.code))replace=true
        if(rec.notice){err.receipt=[err.receipt,rec.notice].filter(Boolean).join('\n');if(ui.show())ui.write(err.receipt)}
        ui.end();ui.write('[turn ended] '+(cancelled?'cancelled':['runtime_exited','runtime_recovering'].includes(err.code)?err.code:'incomplete')+'; not replayed');throw err
      }
      finally {fileReplyRef=undefined;activeBrief=false;unattendedBrief=false;declinedShell=false;composeOnly=false;ownerTurn=false;peerShellTurn=false;peerReply=null;remoteReview=undefined;reportApproval=undefined;pending?.finish(false);busy=false;turnKey=undefined;activeSource='';tool=''}
    }
    function schedule(source,fn,first=false,requestId){
      if(closing||frozen||control||queue.length>=8)return Promise.reject(Error('queue_unavailable'))
      return new Promise((ok,no)=>{
        const job={source,fn,ok,no,requestId};if(first)queue.unshift(job);else queue.push(job)
        void drain()
      })
    }
    async function drain(){
      if(draining)return;draining=true
      try{while(queue.length){
        const j=currentJob=queue.shift()
        try{if(closing||frozen)abort('unavailable');j.ok(await j.fn())}catch(err){j.no(err)}
        finally{currentJob=undefined}
      }}finally{draining=false}
    }
    async function stopTurn(){
      if(!busy||cancelled)return
      cancelled=true;turnKey=undefined;pending?.finish(false)
      await peer?.cancel()
    }
    server=createServer(async(req,res)=>{
      const finish=(code,obj)=>{res.statusCode=code;res.end(JSON.stringify(obj)+'\n')}
      // Keep only structured observations from this request, never the command,
      // title, local review data, external error string, or an approval token.
      try{
        if(req.method==='GET'&&req.url==='/status')return finish(200,status())
        if(req.method!=='POST'||req.headers['x-workshop-generation']!==generation)return finish(409,{error:'stale_generation'})
        if(req.url==='/claim-verification'){
          const claim=challengeNotice;challengeNotice=undefined
          if(!claim||Date.now()>=claim.expiry)return finish(404,{error:'unavailable'})
          return finish(200,{url:claim.url})
        }
        if(req.url==='/scheduled-brief'){
          if(!trustedLocalBrief||closing||frozen||control||!await localBriefEnabled(e.KA_CONFIG_DIR||join(ka,'config'),name))return finish(403,{ok:false})
          let s='';for await(const b of req){s+=b;if(s.length>100)return finish(400,{ok:false})}
          const job=JSON.parse(s)
          if(!job||Object.keys(job).length!==1)return finish(400,{ok:false})
          const ref=jobs.issue(job.wellness,await localStatus(ka,e.KA_CONFIG_DIR))
          try{
            await deliverRef(Number(e.KA_CHANNEL_PORT),name,ref)
            if(jobs.drop(ref))throw Error('job_not_claimed')
            return finish(200,{ok:true})
          }finally{jobs.drop(ref)}
        }
        if(req.url==='/freeze'){if(status().busy||recovering)return finish(409,{error:'busy'});frozen=true;return finish(200,status())}
        if(req.url==='/reload-peer'){
          // Only the frozen generation can replace its own child. No caller
          // supplies a binary, profile, model or session. Never replay a turn.
          if(!frozen||status().busy||recovering||closing||!id||!model||status().verificationPending)
            return finish(409,{error:'not_frozen_idle'})
          const original=id,selected=model
          control=true
          try{
            replace=true
            await ready()
            if(id!==original||model!==selected||!peer?.isAlive())abort('rebind_failed')
          }finally{control=false}
          return finish(200,status())
        }
        if(req.url==='/unfreeze'){
          if(control||recovering||replace||!peer?.isAlive())return finish(409,{error:'peer_not_ready'})
          frozen=false;return finish(200,status())
        }
        if(req.url==='/cancel-turn'){
          let s='';for await(const b of req){s+=b;if(s.length>100)return finish(400,{ok:false})}
          const {requestId}=JSON.parse(s)
          if(typeof requestId!=='string'||!/^[0-9a-f-]{36}$/.test(requestId))return finish(400,{ok:false})
          // A Channel turn may be waiting behind a local console turn. Never
          // translate a stale cancel into "stop whatever is running now".
          const index=queue.findIndex(j=>j.requestId===requestId)
          if(index>=0){
            queue.splice(index,1)[0].ok({interrupted:true,text:'已撤回，未执行。'})
          }else{
            if(!busy||currentJob?.requestId!==requestId||currentJob.finished)return finish(409,{ok:false})
            await stopTurn()
          }
          return finish(200,{ok:true})
        }
        if(req.url==='/decision'){
          let input='';for await(const b of req){input+=b;if(input.length>200)return finish(400,{ok:false})}
          const d=JSON.parse(input)
          if(!pending?.remote||pending.scope!==turnKey||pending.id!==d.id||typeof d.allow!=='boolean')return finish(409,{ok:false})
          pending.finish(d.allow,d.allow?undefined:d.expired===true?'remote_timeout':'remote_denied');return finish(200,{ok:true})
        }
        if(req.url!=='/turn')return finish(404,{error:'unsupported_request'})
        let s='';for await(const b of req){s+=b;if(s.length>16*1024*1024)abort('message_too_large')}
        const {content,requestId,scheduledInput,images=[],ownerReview=false,verifiedOwner=false,verifiedPeer=false,verifiedPeerName,todoReview:canReviewTodo=false,captureLength,acceptImages,replyRef}=JSON.parse(s)
        if(requestId!==undefined&&(typeof requestId!=='string'||!/^[0-9a-f-]{36}$/.test(requestId)||
          currentJob?.requestId===requestId||queue.some(j=>j.requestId===requestId)))return finish(400,{ok:false})
        if(typeof content!=='string'||!Array.isArray(images)||images.length>10||
          images.some(i=>i?.type!=='image'||!['image/png','image/jpeg','image/webp'].includes(i.mimeType)||typeof i.data!=='string')||
          (images.length&&!peer?.features.image))abort('unsupported_input')
        if(queue.length>=8||control||frozen||closing)return finish(409,{error:'busy'})
        // A reference can only redeem the fixed job already submitted via this
        // mate's owner-private socket. Never pass references to the model/UI.
        const scheduled=jobs.take(content)
        if(scheduled&&(images.length||ownerReview||verifiedOwner))return finish(400,{ok:false})
        res.setHeader('content-type','application/x-ndjson')
        const emit=obj=>!res.destroyed&&!res.writableEnded&&res.write(JSON.stringify(obj)+'\n')
        emit({kind:'start'})
        // JSON permits leading whitespace. Keep the channel's socket idle timer
        // alive without a synthetic agent delta, Telegram edit or tool progress.
        const heartbeat=setInterval(()=>{if(!res.destroyed&&!res.writableEnded)res.write(' ')},15000)
        res.once('close',()=>clearInterval(heartbeat))
        // Do not cancel or retry if the caller disappears after submitting.
        res.once('close',()=>{if(remoteReview===review&&review){remoteReview=undefined;if(pending?.remote)pending.finish(false,'disconnected')}})
        const review=ownerReview===true?(event=>emit(event)):undefined
        // Explicit opt-in keeps older Channel readers compatible. Only ACP
        // assistant image blocks; never thoughts, tool output or file URIs.
        let remaining=28*1024*1024, count=0
        const sentImages=new Set()
        const imageOutput=acceptImages===true&&!scheduled&&!scheduledInput&&!verifiedPeer?({data,mimeType})=>{
          if(typeof data==='string'&&data.length<=Math.ceil(28*1024*1024/3)*4&&['image/png','image/jpeg','image/webp'].includes(mimeType)){
            const key=createHash('sha256').update(mimeType).update(data).digest('hex')
            if(sentImages.has(key))return
            if(count<5)sentImages.add(key)
          }
          if(++count>6)return
          if(count>5||typeof data!=='string'||data.length>Math.ceil(remaining/3)*4||
             !['image/png','image/jpeg','image/webp'].includes(mimeType)){
            emit({kind:'image'});return
          }
          remaining-=Buffer.byteLength(data,'base64')
          emit({kind:'image',mimeType,data})
        }:undefined
        if(review)review.todo=canReviewTodo===true
        const answer=await schedule('channel',()=>{
          if(res.destroyed)abort('disconnected_before_submission')
          return turn([{type:'text',text:scheduled||content},...images],text=>emit({kind:'delta',text}),review,scheduled?'local-cron':'channel',!!scheduled||verifiedOwner===true||ownerReview===true,!scheduled&&verifiedPeer===true,verifiedPeerName,captureLength,scheduledInput,imageOutput,replyRef)
        },false,requestId)
        return finish(200,{kind:'final',...answer})
      }catch(err){if(res.headersSent)res.end(JSON.stringify({kind:'error',error:'turn_incomplete',notice:err.receipt})+'\n');else finish(400,{error:'request_rejected'})}
    })
    // withMate holds the exclusive identity lock. Only its owner may replace a stale socket.
    await unlink(socket).catch(err=>{if(err.code!=='ENOENT')throw err})
    await new Promise((ok,no)=>{server.once('error',no);server.listen(socket,ok)})
    await chmod(socket,0o600)
    let registering=false, announced=false
    async function register(){
      if(registering||closing)return
      if(replace||!peer?.isAlive()){
        if(!busy&&!frozen&&!control&&Date.now()>=retryAt)await ready().catch(()=>{})
        if(replace||!peer?.isAlive())return
      }
      registering=true
      try{const r=await localFetch('channel', endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({generation}),signal:AbortSignal.timeout(2500)})
        if(r.ok&&!announced){ui.write('Antigravity ready: '+name+' '+model+' · /help');announced=true}
      }catch{}finally{registering=false}
    }
    await register();timer=setInterval(register,2500)
    const rl=ui.rl
    const enqueue=(text,first=false)=>{
      if(busy||queue.length)ui.write(first?'[next] interrupt requested':'[queued] after current turn')
      return schedule('pane',()=>turn(text,()=>{},undefined,'pane'),first)
    }
    rl.on('SIGINT',()=>{if(busy)void stopTurn().catch(()=>{});else ui.write('Idle. /help for controls.')})
    rl.on('line',async s=>{try{
      if(s==='/status')ui.write(JSON.stringify(status()))
      else if(s==='/help')ui.write('Text: follow-up in same session. /interrupt TEXT: cancel then follow up. /cancel: stop active turn. /queue /drop /status /view full|private /model MODEL')
      else if(s==='/queue')ui.write('Waiting: '+(queue.map(j=>j.source).join(', ')||'none'))
      else if(s==='/drop'){const keep=[];for(const j of queue){if(j.source==='pane')j.no(Error('dropped'));else keep.push(j)}queue=keep;ui.write('Removed waiting pane inputs.')}
      else if(s==='/view full'||s==='/view private')ui.view(s==='/view full')
      else if(pending?.review&&s==='/review '+pending.id){console.log('Local review:',pending.review.replace(/[\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'?'));pending.seen=true}
      else if(pending&&s==='/allow '+pending.id&&pending.seen)pending.finish(true)
      else if(pending&&s==='/deny '+pending.id)pending.finish(false,'denied')
      else if(s==='/cancel'){await stopTurn();ui.write('Cancel requested (active turn only).')}
      else if(s.startsWith('/interrupt ')&&s.slice(11).trim()){
        if(queue.length>=8||closing||frozen||control)abort('queue_unavailable')
        const stop=stopTurn();await Promise.all([stop,enqueue(s.slice(11).trim(),true)])
      }
      else if(s.startsWith('/model ')&&!busy&&!queue.length&&!frozen&&!control){control=true;try{await ready();model=await peer.model(s.slice(7).trim());ui.write(model)}finally{control=false}}
      else if(s.startsWith('/'))console.log('Unsupported or busy')
      else if(s.trim())await enqueue(s)
    }catch{ui.write('[pane] request did not complete')}})
    try{await stopped}finally{closing=true;ui.close();clearInterval(timer);pending?.finish(false);server.close();server.closeAllConnections();await recovering?.catch(()=>{});await peer?.close();peer=null
      await localFetch('channel', endpoint,{method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify({generation}),signal:AbortSignal.timeout(1500)}).catch(()=>{})}
  })
}catch(err){console.error('Antigravity host stopped:',/^[a-z_]+$/.test(err.message)?err.message:'startup_failed');process.exitCode=1}
finally{clearInterval(timer);server?.close();await peer?.close();await gateway?.close()}
