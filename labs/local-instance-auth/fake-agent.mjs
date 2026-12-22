// Child-only stub: no real network or token, including on test failure.
import {setTimeout as delay} from 'node:timers/promises'
import {createHash} from 'node:crypto'
const file=Buffer.from([0,17,42,255])
const media='https://lookaside.fbsbx.com/agent/v1/media/doc-1/content'
const incoming=[]
let rejected=false
process.on('message', m=>incoming.push(m))
globalThis.fetch=async (url,init)=>{
  const u=new URL(url)
  if((u.origin!=='https://api.whatsapp.com' && u.href!==media)||init.headers.Authorization!=='Bearer synthetic'||
     init.redirect!=='error')throw new Error('unexpected request')
  if(u.href===media)return new Response(file)
  if(u.pathname==='/agent/v1/media/doc-1')return Response.json({
    id:'doc-1',messaging_product:'whatsapp',url:media,file_size:file.length,
    sha256:createHash('sha256').update(file).digest('hex'),
  })
  if(u.pathname==='/agent/v1/updates'){
    await delay(350)
    if(!rejected){
      rejected=true
      return Response.json({error:{code:190,message:'secret-canary'}},{status:401})
    }
    const offset=Number(u.searchParams.get('offset'))
    if(!incoming[offset])return new Response(null,{status:204})
    return Response.json({object:'whatsapp_agent_platform',entry:[{id:'456',changes:[{
      field:'messages',value:{messaging_product:'whatsapp',messages:[incoming[offset]]}
    }]}],next_offset:offset+1})
  }
  if(u.pathname==='/agent/v1/statuses')return Response.json({success:true})
  if(u.pathname==='/agent/v1/messages'){
    process.send(JSON.parse(init.body))
    return Response.json({messages:[{id:'wamid.reply'}]})
  }
  throw new Error('unexpected API')
}
