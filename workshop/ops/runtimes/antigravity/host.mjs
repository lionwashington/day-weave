import {createServer} from 'node:http'
import {createInterface} from 'node:readline'
import {realpath,stat,mkdir,readFile,chmod,unlink} from 'node:fs/promises'
import {join,resolve,isAbsolute} from 'node:path'
import {randomUUID} from 'node:crypto'
import {connect,withMate} from './adapter.mjs'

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
    const ask=(title,review)=>new Promise(resolve=>{
      if(pending||closing||!busy){resolve(false);return}
      const id=randomUUID()
      // Local operator only; never auto-approve, never display raw shell contents on Channel.
      const label=String(title||'tool').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,200)
      console.log('Permission:',label,'/allow '+id+' or /deny '+id,review?'(inspect locally: /review '+id+')':'')
      const timeout=setTimeout(()=>{if(pending?.id===id)pending.finish(false)},25000)
      pending={id,review,seen:!review,finish:allow=>{clearTimeout(timeout);pending=null;resolve(allow)}}
    })
    const approveOnce=async({choices,toolCall})=>(gateway.autoRead?.(toolCall)||await ask(toolCall.title))?choices[0].optionId:null
    const {loadPolicy,startGateway}=await import('./tool-gateway.mjs')
    const ka=e.KA_HOME||join(process.env.HOME,'.knowledge-assistant')
    const policy=await loadPolicy(e.KA_CONFIG_DIR||join(ka,'config'),name,cwd)
    gateway=await startGateway({policy,cwd,ka,home,isActive:()=>busy&&!closing&&!frozen&&turnKey,
      confirm:(tool,args)=>ask('Confirm '+tool,JSON.stringify(args))})
    peer=await connect({binary:e.KA_AGY_BIN,cwd,home,approveOnce,mcpServers:gateway.servers})
    const id=await peer.open(saved);await peer.model(requested);await bind(id)
    const status=()=>({name,cwd,generation,id,model:peer.advertisedGemini().current,busy,frozen,alive:peer.isAlive()&&!closing})
    async function turn(input,emit) {
      if(frozen||closing||busy)abort('busy')
      busy=true;turnKey=randomUUID()
      const guide='Workshop: for daily workflows use skill_list/skill_read and the named tools when available. Use native web search with dated sources. Report unavailable inputs, never invent a result. Channel delivers the final reply automatically.'
      const payload=policy?[{type:'text',text:guide},...(Array.isArray(input)?input:[{type:'text',text:input}])]:input
      try {return await peer.prompt(payload,emit)} finally {pending?.finish(false);busy=false;turnKey=undefined}
    }
    server=createServer(async(req,res)=>{
      const finish=(code,obj)=>{res.statusCode=code;res.end(JSON.stringify(obj)+'\n')}
      try{
        if(req.method==='GET'&&req.url==='/status')return finish(200,status())
        if(req.method!=='POST'||req.headers['x-workshop-generation']!==generation)return finish(409,{error:'stale_generation'})
        if(req.url==='/freeze'){if(busy)return finish(409,{error:'busy'});frozen=true;return finish(200,status())}
        if(req.url==='/unfreeze'){frozen=false;return finish(200,status())}
        if(req.url!=='/turn')return finish(404,{error:'unsupported_request'})
        let s='';for await(const b of req){s+=b;if(s.length>16*1024*1024)abort('message_too_large')}
        const {content,images=[]}=JSON.parse(s)
        if(typeof content!=='string'||!Array.isArray(images)||images.length>10||
          images.some(i=>i?.type!=='image'||!['image/png','image/jpeg','image/webp'].includes(i.mimeType)||typeof i.data!=='string')||
          (images.length&&!peer.features.image))abort('unsupported_input')
        if(busy||frozen||closing)return finish(409,{error:'busy'})
        res.setHeader('content-type','application/x-ndjson')
        const emit=obj=>res.write(JSON.stringify(obj)+'\n')
        emit({kind:'start'})
        // Do not cancel or retry if the caller disappears after submitting.
        const answer=await turn([{type:'text',text:content},...images],text=>emit({kind:'delta',text}))
        return finish(200,{kind:'final',text:answer})
      }catch{if(res.headersSent)res.end('{"kind":"error","error":"turn_incomplete"}\n');else finish(400,{error:'request_rejected'})}
    })
    // withMate holds the exclusive identity lock. Only its owner may replace a stale socket.
    await unlink(socket).catch(err=>{if(err.code!=='ENOENT')throw err})
    await new Promise((ok,no)=>{server.once('error',no);server.listen(socket,ok)})
    await chmod(socket,0o600)
    let registering=false, announced=false
    async function register(){
      if(registering||closing)return
      if(!peer.isAlive()){closing=true;shutdown();return}
      registering=true
      try{const r=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({generation}),signal:AbortSignal.timeout(2500)})
        if(r.ok&&!announced){console.log('Antigravity ready:',name,peer.advertisedGemini().current);announced=true}
      }catch{}finally{registering=false}
    }
    await register();timer=setInterval(register,2500)
    const rl=createInterface({input:process.stdin})
    rl.on('line',async s=>{try{
      if(s==='/status')console.log(JSON.stringify(status()))
      else if(pending?.review&&s==='/review '+pending.id){console.log('Local review:',pending.review.replace(/[\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'?'));pending.seen=true}
      else if(pending&&s==='/allow '+pending.id&&pending.seen)pending.finish(true)
      else if(pending&&s==='/deny '+pending.id)pending.finish(false)
      else if(s==='/cancel'){turnKey=undefined;pending?.finish(false);await peer.cancel()}
      else if(s.startsWith('/model ')&&!busy&&!frozen)console.log(await peer.model(s.slice(7).trim()))
      else if(s.startsWith('/'))console.log('Unsupported or busy')
      else if(s.trim()){await turn(s,t=>process.stdout.write(t));console.log()}
    }catch{console.error('Request not completed')}})
    try{await stopped}finally{closing=true;rl.close();clearInterval(timer);pending?.finish(false);server.close();server.closeAllConnections();await peer.close();peer=null
      await fetch(endpoint,{method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify({generation}),signal:AbortSignal.timeout(1500)}).catch(()=>{})}
  })
}catch(err){console.error('Antigravity host stopped:',/^[a-z_]+$/.test(err.message)?err.message:'startup_failed');process.exitCode=1}
finally{clearInterval(timer);server?.close();await peer?.close();await gateway?.close()}
