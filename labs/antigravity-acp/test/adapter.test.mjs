import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,writeFile,stat,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {execFileSync} from 'node:child_process'
const {connect,withMate}=await import(process.env.KA_TEST_SANDBOX==='1'?'../../../workshop/ops/runtimes/antigravity/adapter.mjs':'../adapter.mjs')
const fake=fileURLToPath(new URL('./fake-acp.mjs',import.meta.url))
async function setup(){
  const r=await mkdtemp('/tmp/agy-contract-'), home=join(r,'profile'), cwd=join(r,'shared'),stateRoot=join(r,'state')
  for(const p of [home,cwd,stateRoot])await mkdir(p,{mode:0o700})
  return {home,cwd,stateRoot}
}
const peer=(s,mode)=>connect({...s,binary:process.execPath,args:[fake,...(mode?[mode]:[])],deadline:900})
const code=x=>e=>e.code===x
test('advertised model only, confirmed change, ordered deltas, other session filtered',async t=>{
  const p=await peer(await setup());t.after(()=>p.close())
  await p.open()
  assert.deepEqual(p.advertisedGemini(),{choices:['gemini-a','gemini-b'],current:'gemini-a'})
  for(const m of ['unrelated','gemini-missing'])await assert.rejects(p.model(m),code('unsupported_gemini_model'))
  await assert.rejects(p.prompt('q'),code('model_not_confirmed'))
  await p.model('gemini-b');const parts=[]
  assert.equal(await p.prompt('q',s=>parts.push(s)),'first:gemini-b');assert.deepEqual(parts,['first:','gemini-b'])
})
test('model not confirmed by runtime cannot generate a turn',async t=>{
  const p=await peer(await setup(),'stale');t.after(()=>p.close());await p.open()
  await assert.rejects(p.model('gemini-b'),code('model_not_confirmed'))
  await assert.rejects(p.prompt('q'),code('model_not_confirmed'))
})
test('same uncommitted file is edited in place; two mates sharing cwd resume distinct exact ids',async()=>{
  const s=await setup(),file=join(s.cwd,'draft.txt');await writeFile(file,'original\n');const before=await stat(file)
  const git=(...args)=>execFileSync('git',args,{cwd:s.cwd,encoding:'utf8'})
  git('init','-q');await writeFile(join(s.cwd,'tracked.md'),'staged baseline');git('add','tracked.md')
  await writeFile(join(s.cwd,'tracked.md'),'uncommitted notes');const beforeGit=git('status','--porcelain')
  async function run(mate,ask){return withMate({...s,mate},async(saved,bind)=>{
    const p=await peer(s)
    try{const id=await p.open(saved);await bind(id);await p.model('gemini-b');assert.equal(await p.prompt(ask),'first:gemini-b');return id}
    finally{await p.close()}
  })}
  const a=await run('a','file'),b=await run('b','q')
  assert.notEqual(a,b);assert.equal(await run('a','q'),a);assert.equal(await run('b','q'),b)
  assert.equal(await readFile(file,'utf8'),'original\nrevised\n');assert.equal((await stat(file)).ino,before.ino)
  assert.equal(git('status','--porcelain'),beforeGit)
  assert.deepEqual((await readdir(s.cwd)).sort(),['.git','draft.txt','tracked.md'])
  assert.equal(await readFile(join(s.cwd,'tracked.md'),'utf8'),'uncommitted notes')
  assert.equal((await stat(join(s.stateRoot,'a.antigravity.json'))).mode&0o777,0o600)
})
test('existing binding cannot silently follow changed cwd or latest; lock protects active mate', async()=>{
  const s=await setup();await withMate({...s,mate:'a'},async(_,bind)=>{
    await bind('missing-exact-id')
    await assert.rejects(withMate({...s,mate:'a'},()=>{}),code('mate_locked'))
  })
  const other=join(s.home,'other');await mkdir(other)
  await assert.rejects(withMate({...s,cwd:other,mate:'a'},()=>{}),code('binding_mismatch'))
  const p=await peer(s);try{await assert.rejects(p.open('missing-exact-id'),code('acp_request_failed'))}finally{await p.close()}
})
test('auth errors redacted, unknown runtime and missing capability fail closed',async t=>{
  const s=await setup();await assert.rejects(peer(s,'wrong'),code('wrong_runtime'))
  const p=await peer(s,'auth');t.after(()=>p.close())
  await assert.rejects(p.open(),e=>e.message==='authentication_required')
  const q=await peer(s,'no-resume');t.after(()=>q.close());await assert.rejects(q.open('existing'),code('exact_resume_unavailable'))
})
test('approval is never automatic, busy and cancellation are explicit',async t=>{
  const p=await peer(await setup());t.after(()=>p.close());await p.open();await p.model('gemini-a')
  assert.equal(await p.prompt('permission'),'cancelled')
  let seen;const pending=new Promise(r=>{seen=r})
  const finished=assert.rejects(p.prompt('wait',seen),code('cancelled'));await pending
  await assert.rejects(p.prompt('second'),code('busy'));assert.equal(await p.cancel(),true);await finished
  assert.equal(await p.cancel(),false)
})
test('unexpected exit is an error with no replay; secrets profile/state stay out of the workdir',async t=>{
  const s=await setup(),p=await peer(s);t.after(()=>p.close())
  await p.open();await p.model('gemini-a');await assert.rejects(p.prompt('drop'))
  await assert.rejects(p.prompt('second'))
  await assert.rejects(withMate({...s,stateRoot:s.cwd,mate:'a'},()=>{}),code('workspace_state_overlap'))
  await assert.rejects(withMate({...s,mate:'../escape'},()=>{}),code('bad_mate'))
})
test('real Google binary: initialize; no credentials -> auth required without fallback', {skip:!process.env.LAB_AGY},async t=>{
  const s=await setup(),p=await connect({...s,binary:process.env.LAB_AGY});t.after(()=>p.close())
  assert.equal(p.features.name,'Antigravity ACP Server');assert.equal(p.features.protocol,1)
  assert.ok(p.features.loadSession && p.features.personalOAuth)
  await assert.rejects(p.open(),code('authentication_required'))
})
test('option drift blocks next turn rather than silently generating with a different provider model',async t=>{
  const p=await peer(await setup());t.after(()=>p.close());await p.open();await p.model('gemini-a')
  await p.prompt('drift');await assert.rejects(p.prompt('next'),code('model_not_confirmed'))
})
test('a corrupted/null binding is preserved, not replaced with a new session',async()=>{
  const s=await setup(),f=join(s.stateRoot,'a.antigravity.json')
  for(const content of ['null','{']){
    await writeFile(f,content,{mode:0o600});await assert.rejects(withMate({...s,mate:'a'},()=>assert.fail('invalid binding was accepted')),e=>['invalid_binding','binding_mismatch'].includes(e.code))
    assert.equal(await readFile(f,'utf8'),content)
  }
})
test('explicit approvals can select only advertised allow-once for the active session, never a user question',async t=>{
  const s=await setup();let chosen='forever',calls=0
  const p=await connect({...s,binary:process.execPath,args:[fake],approveOnce:({choices})=>{
    calls++;assert.deepEqual(choices.map(o=>o.optionId),['yes']);return chosen
  }});t.after(()=>p.close())
  await p.open();await p.model('gemini-a')
  assert.equal(await p.prompt('permission'),'cancelled');chosen='yes'
  assert.equal(await p.prompt('permission'),'selected')
  assert.equal(await p.prompt('other-permission'),'cancelled');assert.equal(await p.prompt('question'),'cancelled')
  assert.equal(calls,2)
})
test('offline runner has no external network interface, host home, agent socket or cloud keys', {skip:process.env.DAY_WEAVE_ACP_LAB!=='offline'},async()=>{
  const {networkInterfaces}=await import('node:os')
  assert.ok(Object.keys(networkInterfaces()).every(n=>n==='lo'))
  assert.deepEqual(await readdir('/home'),['lab'])
  assert.deepEqual(await readdir('/run'),[])
  for(const key of ['SSH_AUTH_SOCK','GOOGLE_APPLICATION_CREDENTIALS','GOOGLE_API_KEY','GEMINI_API_KEY','OPENAI_API_KEY','CODEX_HOME','TMUX'])assert.equal(process.env[key],undefined)
})
