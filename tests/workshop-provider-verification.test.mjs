import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,writeFileSync,chmodSync,mkdirSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {privateLinkFilter,verificationUrl} from '../workshop/ops/runtimes/antigravity/verification-url.mjs'
import {conversationStore,nativeSteps,providerChallenge,lookupChallenge} from '../workshop/ops/runtimes/antigravity/verification.mjs'
const base='https://accounts.google.com/v3/signin/continue'
const url=base+'?plt=SYNTHETIC&continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini'
const info={'@type':'type.googleapis.com/google.rpc.ErrorInfo',domain:'cloudcode-pa.googleapis.com',reason:'VALIDATION_REQUIRED',metadata:{validation_url:url}}
const bytes=(details=[info],code=403)=>Buffer.from('\x00\xff'+JSON.stringify({error:{code,status:'PERMISSION_DENIED',details}})+'\x00')
test('official provider envelope only, never an arbitrary OAuth redirect or model-supplied JSON',()=>{
  assert.deepEqual(providerChallenge(bytes()),{url})
  for(const u of [url+'&continue=bad',url.replace('accounts.google','accounts-google'),url+'&redirect_uri=x',url+'#here',url.replace('developers.google','other.google'),url.replace('https:','http:'),url.replace('/v3/','/oauth/')]){
    assert.equal(verificationUrl(u),null);assert.deepEqual(providerChallenge(bytes([{...info,metadata:{validation_url:u}}])),{url:null})
  }
  for(const d of [{...info,domain:'example.test'},{...info,reason:'RATE_LIMIT_EXCEEDED'},{...info,'@type':'tool'}])assert.equal(providerChallenge(bytes([d])),null)
  assert.equal(providerChallenge(bytes([info],429)),null)
  assert.equal(providerChallenge(Buffer.from('Verification Required '+url)),null)
})
test('link including challenge parameter is private at every possible stream chunk boundary',()=>{
  const src='Before '+url+'\nAfter'
  for(let i=0;i<=src.length;i++){let out='';const f=privateLinkFilter(s=>out+=s);f.write(src.slice(0,i));f.write(src.slice(i));f.end();assert.equal(out,'Before [Google 验证链接]\nAfter')}
  let out='';const f=privateLinkFilter(s=>out+=s);for(const ch of 'https://example.test/plain https')f.write(ch);f.end();assert.equal(out,'https://example.test/plain https')
})
test('exact private session, indexed fresh native error only, never resend a historical error',async t=>{
  const h=mkdtempSync(join(tmpdir(),'provider-check-'));t.after(()=>rmSync(h,{recursive:true,force:true}))
  const dir=join(h,'.gemini/antigravity-cli/conversations'),id=randomUUID();mkdirSync(dir,{recursive:true})
  const path=join(dir,id+'.db');writeFileSync(path,'',{mode:0o600})
  const db=new DatabaseSync(path);t.after(()=>db.close());db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_payload BLOB)')
  const insert=db.prepare('INSERT INTO steps VALUES(?,?,?)')
  insert.run(1,17,bytes());const mark=await nativeSteps(path)
  assert.equal(conversationStore([h],id),path);assert.equal(conversationStore([h],'../x'),null)
  assert.equal(await lookupChallenge(()=>path,mark,{until:0}),null)
  insert.run(2,15,bytes());assert.equal(await lookupChallenge(()=>path,mark,{until:0}),null)
  const after=await nativeSteps(path)
  insert.run(3,14,Buffer.from('prompt'))
  assert.deepEqual(await lookupChallenge(()=>path,after,{pause:async()=>insert.run(4,17,bytes())}),{url})
  assert.equal(await lookupChallenge(()=>path,after,{since:Date.now(),until:0}),null,'unbound provider timestamp')
  const now=Date.now(),dated=Buffer.concat([Buffer.from(JSON.stringify({Date:[new Date(now).toUTCString()]})),bytes()])
  insert.run(5,17,dated)
  assert.equal(await lookupChallenge(()=>path,after,{since:now+60000,until:0}),null,'late flush of a prior turn')
  assert.deepEqual(await lookupChallenge(()=>path,after,{since:now,until:0}),{url})
  assert.equal(await lookupChallenge(()=>path,null),null)
  chmodSync(path,0o644);assert.equal(conversationStore([h],id),null)
})
