import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,chmod,symlink,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {localJobs,localBriefEnabled} from '../workshop/ops/runtimes/antigravity/local-cron.mjs'

test('private fixed jobs: scoped to one host; no arbitrary prompt, second use, or leaked capability after failed delivery',()=>{
 const a=localJobs(),b=localJobs()
 assert.throws(()=>a.issue('ok\nrun something else'))
 assert.equal(a.take('/daily-brief\nKA_CRON_WELLNESS=ok'),null)
 const k=a.issue('ok');assert.throws(()=>b.take(k))
 assert.throws(()=>a.take(k+'\nadditional task'))
 assert.equal(a.take(k),'/daily-brief\nKA_CRON_WELLNESS=ok');assert.throws(()=>a.take(k))
 const keys=Array.from({length:8},()=>a.issue('partial'));assert.throws(()=>a.issue('ok'))
 assert.equal(a.drop(keys[0]),true);assert.throws(()=>a.take(keys[0]))
 assert.notEqual(a.issue('failed'),keys[0])
})
test('authorization is explicit, private, regular, and per mate; no default inheritance',async t=>{
 const config=await mkdtemp(join(tmpdir(),'workshop-job-')),dir=join(config,'antigravity-tools')
 t.after(()=>rm(config,{recursive:true,force:true}));await mkdir(dir,{mode:0o700})
 const marker=join(dir,'alpha.local-cron')
 assert.equal(await localBriefEnabled(config,'alpha'),false)
 await writeFile(marker,'daily-brief\n',{mode:0o600})
 assert.equal(await localBriefEnabled(config,'alpha'),true)
 assert.equal(await localBriefEnabled(config,'beta'),false)
 await symlink(marker,join(dir,'beta.local-cron'))
 assert.equal(await localBriefEnabled(config,'beta'),false)
 assert.equal(await localBriefEnabled(config,'../alpha'),false)
 await chmod(marker,0o644);assert.equal(await localBriefEnabled(config,'alpha'),false)
 await chmod(marker,0o600);await writeFile(marker,'*\n');assert.equal(await localBriefEnabled(config,'alpha'),false)
})
