import assert from 'node:assert/strict'
import {readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createHash} from 'node:crypto'

export async function mixedSwitch({cwd,env,original,command,wait,state,turn,manager,channel,runtimeTargetOf,wrapper,setShell,getOutput,dual,rendered}){
  const git=(...args)=>execFileSync('git',args,{cwd,env,encoding:'utf8'}).trim()
  const report=s=>console.log(JSON.stringify({scenario:s,passed:true}))
  git('init','-q');writeFileSync(join(cwd,'tracked.txt'),'base\n');git('add','tracked.txt')
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','synthetic fixture')
  const head=git('rev-parse','HEAD')
  await command('new-session','beta');if(!dual)await turn('beta')
  const sibling=(await state('beta')).threadId
  const siblingOwner=join(env.KA_STATE_DIR,'codex-app-servers/beta.instance.lock/pid'),siblingPid=readFileSync(siblingOwner,'utf8')
  const numbers=async()=>(await fetch('http://127.0.0.1:'+channel.address().port+'/api/status').then(r=>r.json())).channel_numbers
  const initialNumbers=await numbers()
  assert.notEqual(sibling,original)
  // Real Codex executes the shell calls emitted by the deterministic loopback model.
  if(dual)await turn('alpha','In this isolated fixture only, read tracked.txt and verify it contains base and a newline. Append codex-dirty and a newline. Create draft.txt containing original and a newline. Use local tools, do not change anything else or commit. Reply OK.')
  else {setShell("printf 'codex-dirty\\n' >> tracked.txt && printf 'original\\n' > draft.txt");await turn('alpha')}
  assert.equal(readFileSync(join(cwd,'draft.txt'),'utf8'),'original\n');assert.match(readFileSync(join(cwd,'tracked.txt'),'utf8'),/codex-dirty/)
  const live=process.env.KA_LIVE_AGY==='1',gemini=live?'gemini-4-neon':'gemini-b'
  const approvals=new Set()
  const tm=(...args)=>execFileSync(wrapper,args,{env,encoding:'utf8',stdio:['ignore','pipe','ignore']})
  const monitor=live?setInterval(()=>{try{
    const pane=tm('list-panes','-a','-F','#{pane_id} #{@ka_channel} #{@ka_runtime}').split('\n').find(s=>/^%\d+ alpha antigravity$/.test(s))?.split(' ')[0]
    if(!pane)return
    for(const m of tm('capture-pane','-p','-t',pane).matchAll(/^Permission: (?:File|Read|Edit|Write) (?:\/work\/)?(?:tracked|draft)\.txt \/allow ([a-f0-9-]{36}) /gm)){
      if(approvals.has(m[1]))continue
      tm('send-keys','-t',pane,'-l','/allow '+m[1]);tm('send-keys','-t',pane,'Enter');approvals.add(m[1])
    }
  }catch{}},200):null
  monitor?.unref()
  const sw=command('switch-runtime','alpha','antigravity','--model',gemini)
  sw.catch(()=>{})
  await wait(async()=>(await state('alpha')).held)
  const q=live?'This is an isolated two-file integration fixture. Use file tools only in the current working directory. Read both tracked.txt and draft.txt. Only if tracked.txt contains exactly "base\\ncodex-dirty\\n" and draft.txt is exactly "original\\n", append "agy" and a newline to tracked.txt, and "revised" and a newline to draft.txt. Preserve all other bytes. Do not use git or change anything else. Then reply briefly.':'file'
  await runtimeTargetOf('alpha').deliver({content:q,meta:{chat_id:'synthetic'}})
  try{await sw}finally{clearInterval(monitor)}
  await wait(()=>readFileSync(join(cwd,'draft.txt'),'utf8')==='original\nrevised\n',live?125000:20000)
  assert.equal(readFileSync(join(cwd,'tracked.txt'),'utf8'),'base\ncodex-dirty\nagy\n')
  const target=await state('alpha'),sid=target.threadId
  assert.equal(target.runtime,'antigravity');assert.equal(target.model,gemini)
  assert.equal((await state('beta')).threadId,sibling)
  assert.equal(readFileSync(siblingOwner,'utf8'),siblingPid);assert.equal((await numbers()).alpha,initialNumbers.alpha)
  assert.equal(existsSync(join(env.KA_STATE_DIR,'codex-app-servers/alpha.instance.lock/pid')),false)
  report('held message delivered once to ACP; tracked and untracked Codex edits read and modified')
  const url='http://127.0.0.1:'+channel.address().port+'/api/runtimes/active/alpha/deliver'
  if(!live){assert.equal((await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:'{"content":"ping"}'})).status,200)
    const stubDir=join(env.KA_HOME,'kb/core/dist');mkdirSync(stubDir,{recursive:true})
    // Isolate only configuration lookup. Run the actual installed cron runner,
    // status probe, active HTTP route, ACP process and final platform rendering.
    writeFileSync(join(stubDir,'config-cli.js'),'process.stdout.write("alpha\\n")')
    const config=join(env.KA_CONFIG_DIR,'cron.yaml')
    writeFileSync(config,'version: 1\njobs:\n  - name: fixture\n    schedule: "daily 07:00"\n    kind: inject-prompt\n    command: "scheduled fixture"\n    enabled: true\n')
    const before=rendered.length
    await promisify(execFile)('bash',[join(env.KA_HOME,'cron/ops/cron-run.sh'),'fixture','--foreground'],{env})
    assert.equal(rendered.slice(before).filter(s=>s.includes('first:gemini-b')).length,1)
    report('manual isolated cron-run → active ACP route → one reply, no scheduler installed')}
  await command('switch-runtime','alpha','codex')
  assert.equal((await state('alpha')).threadId,original)
  assert.equal(existsSync(join(env.KA_STATE_DIR,'antigravity/alpha.antigravity.lock')),false)
  if(dual){
    const expected=createHash('sha256').update(readFileSync(join(cwd,'draft.txt'))).update(readFileSync(join(cwd,'tracked.txt'))).digest('hex'),offset=rendered.length
    await turn('alpha','Use a local tool to calculate SHA-256 of the exact bytes of draft.txt immediately followed by tracked.txt. Return just its hex digest. Do not change files.')
    assert.ok(rendered.slice(offset).some(s=>s.includes(expected)),'did not return the independently verified file digest')
  }else{setShell('cat draft.txt tracked.txt');await turn('alpha');assert.match(getOutput(),/revised/);assert.match(getOutput(),/codex-dirty/)}
  assert.equal(git('rev-parse','HEAD'),head);assert.equal(git('stash','list'),'');assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm).length,1)
  report('Codex resumes original exact ID and reads ACP edits; no stash, commit or workspace copy')
  await command('switch-runtime','alpha','antigravity')
  assert.equal((await state('alpha')).threadId,sid)
  assert.equal((await state('alpha')).model,gemini)
  report('second switch resumes exact ACP session and prior Gemini selection')
  await command('switch-runtime','alpha','codex')
  await assert.rejects(command('switch-runtime','alpha','antigravity','--model','gemini-missing'))
  assert.equal((await state('alpha')).runtime,'codex');assert.equal((await state('alpha')).threadId,original)
  assert.equal((await state('beta')).threadId,sibling);assert.equal((await state('alpha')).held,false)
  assert.equal(readFileSync(siblingOwner,'utf8'),siblingPid);assert.deepEqual(await numbers(),initialNumbers)
  report('unknown advertised model rolls back to exact original Codex without changing sibling or workspace')
}
