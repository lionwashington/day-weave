// Linux-only real bwrap parent chain, no subscription or live services.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawn, execFileSync} from 'node:child_process'
import {once} from 'node:events'

const check=fileURLToPath(new URL('../../workshop/ops/runtimes/antigravity/pane-identity.mjs', import.meta.url))
test('accept only the bound ACP host behind the expected pane', {timeout:15000}, async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pane-identity-'))
  const entry=join(dir,'bin/start-pane.sh')
  mkdirSync(join(dir,'bin'))
  writeFileSync(entry,'#!/bin/sh\nexec node "$(dirname "$0")/../host.mjs" "$@"\n',{mode:0o700})
  writeFileSync(join(dir,'host.mjs'),'console.log(process.pid);process.stdin.resume()')
  const pane=spawn('bwrap',['--unshare-user','--die-with-parent','--ro-bind','/','/','--',entry,'demo'])
  const done=once(pane,'exit')
  try{
    const pid=Number(await Promise.race([once(pane.stdout,'data').then(([d])=>String(d)),done.then(()=>NaN)]))
    assert.ok(pid>1 && pid!==pane.pid)
    const status={pid,name:'demo',id:'session',alive:true}
    const probe=(leader,mate='demo',overrides={})=>execFileSync(process.execPath,
      [check,String(leader),'demo',mate,dir],{input:JSON.stringify({...status,...overrides}),encoding:'utf8'})
    assert.equal(probe(pane.pid),'session')
    assert.equal(probe(pid),'session')
    assert.equal(probe(process.pid),'')
    assert.equal(probe(pane.pid,'other'),'')
    assert.equal(probe(pane.pid,'demo',{name:'other'}),'')
    assert.equal(probe(pane.pid,'demo',{alive:false}),'')
    assert.equal(probe(pane.pid,'demo',{pid:process.pid}),'')
  }finally{
    pane.stdin.end()
    await done
    rmSync(dir,{recursive:true,force:true})
  }
})
