import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {connect,withMate} from './adapter.mjs'

const [op,mate,model] = process.argv.slice(2)
let peer
try {
  if(process.env.DAY_WEAVE_ACP_LAB!=='offline') throw new Error('use_sandbox_runner')
  if(!['doctor','auth-check','run'].includes(op)) throw new Error('invalid_command')
  const home=process.env.HOME,cwd=process.cwd(),stateRoot=join(home,'mate-state')
  peer=await connect({binary:'/tools/agy',home,cwd})
  if(op==='doctor') console.log(JSON.stringify(peer.features))
  else if(op==='auth-check') {await peer.open();console.log('{"session_new":true}')}
  else {
    await mkdir(stateRoot,{recursive:true,mode:0o700})
    await withMate({stateRoot,mate,cwd},async(id,bind)=>{
      await bind(await peer.open(id)); await peer.model(model)
      let q='';for await(const chunk of process.stdin)q+=chunk
      if(!q.trim()) throw new Error('empty_prompt')
      const answer=await peer.prompt(q,t=>console.log(JSON.stringify({type:'delta',text:t})))
      console.log(JSON.stringify({type:'done',chars:answer.length}))
    })
  }
} catch(e) {
  const code=e.code??e.message
  console.error(JSON.stringify({ok:false,error:/^[a-z_]+$/.test(code)?code:'lab_error'}))
  process.exitCode=code==='authentication_required'?3:1
} finally {await peer?.close()}
