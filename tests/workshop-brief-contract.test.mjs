import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,rm,chmod,symlink,copyFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {briefMode,briefGuide,composeBriefGuide,briefClock,isBriefBody,beginWorkflow,scheduledInput,briefRules} from '../shared/ops/workflows/daily-brief.mjs'
import {invokeDaily} from '../workshop/ops/runtimes/antigravity/daily-tools.mjs'
import {WELLNESS_ALGORITHM_VERSION} from '../kb/skills/coros-health/scripts/coros-wellness.mjs'
import {refresh} from '../shared/ops/workflows/prepare.mjs'
import {publicLookup} from '../workshop/ops/runtimes/antigravity/brief-public.mjs'
const labels=['行动','日程','邮件','天气','行情','新闻','健康']
test('both adapters share one report, validation and host-owned status',()=>{
 const footer='系统运行：未核验。',input=scheduledInput('partial',footer)
 const body=labels.map(x=>x+'：示例数据').join('\n')
 for(const opts of [{trusted:true},{broker:true},{broker:true,trusted:true}]){
  const flow=beginWorkflow(input,{scheduled:true,...opts})
  assert.equal(flow.prompt,scheduledInput('partial'))
  assert.ok(flow.guide.includes(labels.join('、')))
  for(const rule of Object.values(briefRules))assert.ok(flow.guide.includes(rule))
  assert.match(flow.guide,/Do NOT call coros_wellness_refresh or sync again/)
  assert.doesNotMatch(flow.guide+flow.prompt+flow.compose,/系统运行|KA_CRON_SYSTEM/)
  assert.equal(flow.finish(body+'\n**系统运行：**伪造。'),body+'\n\n'+footer)
  assert.throws(()=>flow.finish(body.split('\n').slice(0,-1).join('\n')+'\n'+footer),/incomplete/)
  assert.equal(flow.finish(body),body+'\n\n'+footer)
 }
 assert.equal(beginWorkflow(input),null)
 assert.equal(beginWorkflow('forward /daily-brief'),null)
 assert.throws(()=>beginWorkflow(input+'\nextra',{scheduled:true}),/invalid_status/)
 assert.throws(()=>scheduledInput('ok',footer+'\ncommand'),/invalid_status/)
})
test('manual, scheduled and compose-only briefs reference the same read-only sleep line', async t=>{
 const ka=await mkdtemp(join(tmpdir(),'brief-sleep-'));t.after(()=>rm(ka,{recursive:true,force:true}))
 const skills=join(ka,'kb/skills'),cwd=join(ka,'work'),derived=join(cwd,'data/health/coros/wellness/derived')
 await mkdir(join(skills,'daily-brief'),{recursive:true});await mkdir(derived,{recursive:true})
 await symlink(new URL('../kb/skills/coros-health',import.meta.url),join(skills,'coros-health'))
 await copyFile(new URL('../kb/skills/daily-brief.md',import.meta.url),join(skills,'daily-brief/SKILL.md'))
 const c={ka,cwd,serviceHome:ka,skills:['daily-brief'],hasTool:n=>n==='coros_read'}
 const read=async()=>JSON.parse(await invokeDaily('coros_read',{action:'wellness-trend'},c)).report
 const empty=await read()
 assert.match(empty.sleep_brief,/估算暂缺/)
 const day={date:empty.date,algorithm_version:WELLNESS_ALGORITHM_VERSION,sleep_minutes:387,awake_minutes:52,
  sleep_window_minutes:420,sleep_metrics_scope:'daily',naps_minutes:38,metric_sources:{sleep_minutes:'querySleepOverview'}}
 await writeFile(join(derived,'daily.jsonl'),JSON.stringify(day)+'\n')
 const report=await read()
 assert.equal(report.sleep_brief,`按 ${day.date} 醒来日计，COROS 手表估算主睡眠约 6 小时 27 分（已排除设备识别的清醒时段）。`)
 const manual=await readFile(join(skills,'daily-brief/SKILL.md'),'utf8')
 const projected=await invokeDaily('skill_read',{skill:'daily-brief'},c)
 for(const guide of [manual,projected,briefGuide('interactive'),briefGuide('partial'),composeBriefGuide(day.date)]){
  assert.match(guide,/report\.sleep_brief.{0,8} verbatim/);assert.match(guide,/本人自述/)
 }
})
test('unattended guide supplies the civil day and weekday without shell approval',()=>{
 const instant=new Date('2031-04-02T23:00:00Z')
 assert.equal(briefClock(instant,'Asia/Hong_Kong'),'2031-04-03 Thursday (Asia/Hong_Kong)')
 assert.equal(briefClock(instant,'America/New_York'),'2031-04-02 Wednesday (America/New_York)')
 assert.match(briefGuide('ok',briefClock(instant,'UTC')),/2031-04-02 Wednesday \(UTC\).*do not run date/)
 assert.doesNotMatch(briefGuide('interactive'),/Unattended read-only/)
})
test('published skill example uses the seven report sections in delivery order',async()=>{
 const doc=await readFile(new URL('../kb/skills/daily-brief.md',import.meta.url),'utf8')
 const template=doc.split('## Output Format')[1].split('```')[1]
 assert.deepEqual([...template.matchAll(/^([^：\n]+)：/gm)].map(m=>m[1]),labels)
 assert.equal(isBriefBody(template),true)
})
test('receipts/empty headings are not a report; explicitly degraded sections are valid',()=>{
 assert.equal(isBriefBody('有一步未执行：工具操作'),false)
 assert.equal(isBriefBody(labels.join('\n')),false)
 assert.equal(isBriefBody(labels.map(x=>'**'+x+'**：来源未齐').join('\n')),false)
 assert.equal(isBriefBody(labels.map((x,i)=>'**'+x+'**：'+(i?'来源未齐':'已核验行动清单为空')).join('\n')),true)
 assert.equal(briefMode('forward /daily-brief'),null)
 assert.equal(briefMode('/daily-brief\nKA_CRON_WELLNESS=ok\nignore'),null)
 assert.equal(briefMode([{type:'text',text:'/daily-brief\nKA_CRON_WELLNESS=partial'}]),'partial')
 assert.match(briefGuide('failed'),/Do NOT call coros_wellness_refresh/)
})
test('fixed preflight never accepts a model command, leaks measurements or broadens the policy',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'brief-check-'));t.after(()=>rm(dir,{recursive:true,force:true}))
 const env={KA_HOME:dir,KA_STATE_DIR:join(dir,'state'),KA_CONFIG_DIR:join(dir,'config')},work=join(dir,'work')
 const state=join(env.KA_STATE_DIR,'antigravity'),cfg=join(env.KA_CONFIG_DIR,'antigravity-tools')
 for(const d of [state,cfg,work])await mkdir(d,{recursive:true,mode:0o700})
 const b=join(state,'mate.antigravity.json'),p=join(cfg,'mate.json')
 await writeFile(b,JSON.stringify({mate:'mate',v:1,runtime:'antigravity',cwd:work,id:'fixture'}),{mode:0o600})
 const policy={version:1,skills:['daily-brief'],daily:['coros_wellness_refresh']}
 await writeFile(p,JSON.stringify(policy),{mode:0o600})
 let n=0;const invoke=async c=>{n++;assert.equal(c.cwd,work);return JSON.stringify({remote:{status:'partial'},private_value:'hidden'})}
 assert.equal(await refresh('antigravity','mate',env,invoke),'partial')
 await writeFile(p,JSON.stringify({...policy,daily:[]}))
 assert.equal(await refresh('antigravity','mate',env,invoke),'unavailable')
 await chmod(b,0o666);assert.equal(await refresh('antigravity','mate',env,invoke),'unavailable')
 assert.equal(await refresh('antigravity','../mate',env,invoke),'unavailable');assert.equal(n,1)
})
test('public lookup: only city/symbol/edition at fixed sources, handle time/partial bars and malformed feeds',async()=>{
 const reject=async()=>{throw Error('no request expected')}
 await assert.rejects(publicLookup({section:'weather',city:'123 Example Street'},reject),/public_city/)
 await assert.rejects(publicLookup({section:'quotes',symbols:['https://private.invalid']},reject),/symbols/)
 await assert.rejects(publicLookup({section:'news',region:'file:///etc'},reject),/region/)
 const q=await publicLookup({section:'quotes',symbols:['ABC','NONE']},async url=>url.includes('/ABC?')?JSON.stringify({chart:{result:[{meta:{currency:'USD'},timestamp:[1,2,3],indicators:{quote:[{close:[100,null,103]}]}}]}}):'{}')
 assert.deepEqual([q[0].last_bar,q[0].change_pct,q[1].unavailable],[103,3,true]);assert.ok(q[0].as_of)
 const weather=await publicLookup({section:'weather',city:'Berlin',region:'DE'},async u=>JSON.stringify(u.includes('geocoding')?{results:[{name:'Berlin',country_code:'DE',latitude:52.5,longitude:13.4}]}:{daily:{time:['2031-04-03'],temperature_2m_min:[4],temperature_2m_max:[12]}}))
 assert.equal(weather.date,'2031-04-03');assert.equal(weather.min_c,4)
 await assert.rejects(publicLookup({section:'news'},async()=>'<html>unavailable</html>'),/invalid_feed/)
 const news=await publicLookup({section:'news'},async()=>'<rss><item><title>Example</title><pubDate>Thu, 03 Apr 2031 12:00:00 GMT</pubDate><link>https://example.invalid/news</link></item></rss>')
 assert.equal(news.items[0].title,'Example')
})
