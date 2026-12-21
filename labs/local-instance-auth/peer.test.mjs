import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer,request} from 'node:http'
import {once} from 'node:events'
import {scopeMateRequest,localMatePeer} from '../../channels/core/src/local-mate-peer.ts'

test('only the matching live tmux pane can attest its Unix connection', {timeout:25000},async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'peer-'))
  const path=join(root,'peer.sock')
  delete process.env.TMUX
  process.env.TMUX_TMPDIR=root
  const tm=(...args)=>execFileSync('tmux',args,{cwd:root,stdio:['ignore','pipe','pipe']})
  const checks=[]
  const srv=createServer((req,res)=>{
    void scopeMateRequest(req,'tools/call','send_to_channel',async()=>{
      checks.push(await localMatePeer(req.url.slice(1)))
      res.end()
    })
  })
  t.after(()=>{
    try{tm('kill-server')}catch{}
    srv.closeAllConnections()
    srv.close()
    rmSync(root,{recursive:true,force:true})
  })
  srv.listen(path)
  await once(srv,'listening')
  function invoke(socketPath,name,headers={}){
    return new Promise((resolve,reject)=>{
      const r=request({socketPath,path:'/'+name,method:'POST',headers,agent:false},res=>{
        res.resume();res.on('end',resolve)
      })
      r.on('error',reject);r.end()
    })
  }
  const runner="const {request}=require('node:http');const invoke="+invoke.toString()+
    ";const fs=require('node:fs');const run=async()=>{if(!fs.existsSync('go'))return setTimeout(run,100);"+
    "await invoke('peer.sock','main');await invoke('peer.sock','other');await invoke('peer.sock','main',{origin:'https://example.invalid'});setTimeout(()=>{},15000)};run()"
  tm('new-session','-d','-s','proof',process.execPath,'-e',runner)
  tm('set-option','-p','-t','proof:0','@ka_channel','main')
  await invoke(path,'main')
  writeFileSync(join(root,'go'),'1')
  for(let i=0;i<120&&checks.length<4;i++)await new Promise(ok=>setTimeout(ok,100))
  assert.deepEqual(checks,[false,true,false,false])
})
