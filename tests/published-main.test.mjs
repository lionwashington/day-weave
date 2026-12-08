import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

test('managed production requires clean, remotely published code; preview is read-only', t => {
  const dir=mkdtempSync(join(tmpdir(),'published-main-')); t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const repo=join(dir,'source'),remote=join(dir,'remote'),rt=join(dir,'runtime')
  const root=fileURLToPath(new URL('../',import.meta.url))
  mkdirSync(join(repo,'scripts'),{recursive:true}); mkdirSync(join(rt,'state'),{recursive:true})
  const env={PATH:process.env.PATH, HOME:dir, KA_HOME:rt, GIT_CONFIG_NOSYSTEM:'1'}
  const cmd=(bin,args)=>spawnSync(bin,args,{cwd:repo,env,encoding:'utf8'})
  const git=(...args)=>assert.equal(cmd('git',args).status,0)
  const guard=()=>cmd('bash',['scripts/verify-production-source.sh',repo])
  const install=()=>cmd('bash',['install.sh','--only','config'])
  copyFileSync(join(root,'scripts/verify-production-source.sh'),join(repo,'scripts/verify-production-source.sh'))
  copyFileSync(join(root,'install.sh'),join(repo,'install.sh'))
  git('init','-q','-b','main'); git('config','user.name','Fixture');git('config','user.email','test@example.invalid')
  git('init','-q','--bare',remote);git('remote','add','origin',remote);git('add','.');git('commit','-qm','baseline');git('push','-q','origin','main')
  writeFileSync(join(rt,'state/require-published-main'),'')
  assert.equal(guard().status,0)
  git('switch','-qc','topic');writeFileSync(join(repo,'untracked'),'x')
  assert.notEqual(guard().status,0)
  assert.match(install().stderr,/not clean/)
  git('add','untracked');git('commit','-qm','change')
  assert.notEqual(guard().status,0)
  assert.match(install().stderr,/not the published main/)
  git('push','-q','origin','HEAD:main');assert.equal(guard().status,0)
  git('remote','set-url','origin',join(dir,'not-present'))
  assert.match(install().stderr,/remote main is unavailable/)
  assert.equal(readFileSync(join(rt,'state/require-published-main'),'utf8'),'')
  assert.doesNotMatch(cmd('bash',['install.sh','--dry-run','--only','config']).stderr,/Production install refused/)
})
