import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {mkdir,mkdtemp,readFile,rm,stat,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,relative} from 'node:path'
import {stageTelegramOriginals} from '../../channels/core/src/telegram-workspace-files.ts'

async function fixture(t:any){
  const dir=await mkdtemp(join(tmpdir(),'stage-originals-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const cache=join(dir,'cache'),work=join(dir,'repo'),folder=join(work,'.telegram-attachments')
  await mkdir(cache);await mkdir(work)
  const git=(...args:string[])=>execFileSync('git',['-C',work,...args],{encoding:'utf8'})
  git('init','-q')
  const entry={path:join(cache,'1-合成.pdf'),kind:'document'},bytes=Buffer.from([37,80,68,70,0,255,128])
  await writeFile(entry.path,bytes)
  return {dir,cache,work,git,folder,entry,bytes}
}
test('workspace originals: exact independent copies, ignored including guard, isolated by mate and delivery',async t=>{
  const {cache,work,git,entry,bytes}=await fixture(t)
  const send=(mate:string)=>stageTelegramOriginals(cache,work,mate,[entry])
  for(const n of ['main','second','main']){
    const [{path}]=await send(n)
    assert.ok(path.startsWith(join(work,'.telegram-attachments',n,'in-')))
    assert.deepEqual(await readFile(path),bytes);assert.equal((await stat(path)).mode&0o777,0o600)
    assert.equal(git('check-ignore','-q','--',relative(work,path)),'')
    assert.equal(git('status','--porcelain','--untracked-files=all'),'')
    git('add','-A');assert.equal(git('ls-files'),'')
    await writeFile(path,'different');assert.deepEqual(await readFile(entry.path),bytes)
  }
})
test('tracked child, unexpected ignore rules, symlinked directory or escaped source: fail closed',async t=>{
  const {cache,work,git,folder,entry}=await fixture(t)
  const run=()=>stageTelegramOriginals(cache,work,'main',[entry])
  await symlink(cache,folder);await assert.rejects(run);await rm(folder)
  await mkdir(folder,{mode:0o700});const g=join(folder,'.gitignore')
  await writeFile(g,'!*.pdf\n');await assert.rejects(run)
  await writeFile(g,'*\n');git('add','-f','.telegram-attachments/.gitignore');await assert.rejects(run)
  git('rm','--cached','-q','.telegram-attachments/.gitignore')
  await symlink(cache,join(folder,'main'));await assert.rejects(run);await rm(join(folder,'main'))
  await assert.rejects(stageTelegramOriginals(cache,work,'../other',[entry]))
  await assert.rejects(stageTelegramOriginals(cache,work,'main',[{...entry,path:g}]))
  await symlink(g,join(cache,'link'));await assert.rejects(stageTelegramOriginals(cache,work,'main',[{...entry,path:join(cache,'link')}]))
})
test('actual terminal utilities operate on workspace paths without a cloud remote', {skip:!existsSync('/usr/bin/rclone')}, async t=>{
  const {cache,work,entry,bytes,git}=await fixture(t)
  const [{path}]=await stageTelegramOriginals(cache,work,'main',[entry])
  const rel=relative(work,path),dest=rel+'.copy'
  execFileSync('ls',['-l','--',rel],{cwd:work})
  execFileSync('/usr/bin/rclone',['--config','/dev/null','copyto',rel,dest],{cwd:work,env:{PATH:'/usr/bin:/bin',HOME:work}})
  assert.deepEqual(await readFile(join(work,dest)),bytes)
  assert.equal(git('status','--porcelain','--untracked-files=all'),'')
})
