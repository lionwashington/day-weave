import {mkdtemp,mkdir,writeFile,symlink} from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {randomBytes} from 'node:crypto'
export async function fixture(cwd){
 const src=fileURLToPath(new URL('../../../',import.meta.url)),dir=await mkdtemp(join(tmpdir(),'daily-fixture-')),ka=join(dir,'ka'),home=join(dir,'service'),gog=join(dir,'fixture-gog')
 cwd||=join(dir,'work');const nonce='LAB'+randomBytes(5).toString('hex')
 const put=async(f,s,mode=0o600)=>{await mkdir(dirname(f),{recursive:true});await writeFile(f,s,{mode})}
 await mkdir(home);await mkdir(join(ka,'kb/skills'),{recursive:true})
 await symlink(join(src,'kb/ops'),join(ka,'kb/ops'))
 for(const n of ['coros-health','kitchen-planner'])await symlink(join(src,'kb/skills',n),join(ka,'kb/skills',n))
 for(const n of ['daily-brief','mail','calendar','kb']){await mkdir(join(ka,'kb/skills',n));await symlink(join(src,'kb/skills',n+'.md'),join(ka,'kb/skills',n,'source.md'))
  const {readFile}=await import('node:fs/promises');await put(join(ka,'kb/skills',n,'SKILL.md'),await readFile(join(src,'kb/skills',n+'.md')))}
 await put(join(cwd,'memory/topics/todo.md'),'## 当前执行看板\n### 测试\n```todo-task\n'+JSON.stringify({id:'fixture',title:nonce,priority:'P1',priority_reason:'test',status:'active',next_action:'test',owner:'user',waiting_for:null,next_check:null,dependencies:[],source:'fixture',last_verified:'2031-04-03',hard_deadline:null,prepare_by:null})+'\n```\n## 历史状态参考\n')
 await put(join(cwd,'data/health/coros/wellness/derived/daily.jsonl'),JSON.stringify({date:'2031-04-03',hrv_ms:42})+'\n')
 await put(gog,'#!/usr/bin/python3\nimport sys,json\na=sys.argv[1:];ok=a[:4]==["--no-input","--json","-a","sandbox@example.invalid"];pair=tuple(a[4:6]);allowed={("calendar","events"),("calendar","create"),("calendar","update"),("calendar","delete"),("gmail","get"),("gmail","thread"),("gmail","search"),("gmail","send")}\nif not ok or pair not in allowed:sys.exit(3)\nprint(json.dumps({"adapter":"/".join(pair),"marker":"'+nonce+'","args":a[6:]}))\n',0o700)
 return {cwd,ka,home,gog,dir,nonce,policy:{version:1,gog,accounts:{demo:'sandbox@example.invalid'},skills:['daily-brief','mail','calendar','kb','coros-health','kitchen-planner'],daily:['skill_list','skill_read','todo_plan','todo_update','google_accounts','gmail_search','gmail_get','gmail_thread','gmail_send','calendar_list','calendar_create','calendar_update','calendar_delete','coros_read','coros_wellness_refresh','kitchen_read','kitchen_record']}}
}
