import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'

const repo=fileURLToPath(new URL('..',import.meta.url))
test('the real pane entrypoint starts the Antigravity host, never a sibling service CLI',t=>{
  const lab=mkdtempSync(join(tmpdir(),'adapter-entry-'))
  t.after(()=>rmSync(lab,{recursive:true,force:true}))
  writeFileSync(join(lab,'gogcli'),'#!/bin/sh\nexit 93\n',{mode:0o700})
  writeFileSync(join(lab,'node'),'#!/bin/sh\nprintf "%s\\n" "$@"\n',{mode:0o700})
  const r=spawnSync('/bin/bash',[join(repo,'workshop/ops/start-pane.sh'),'antigravity','mate-a',lab,'--model','gemini-test'],{
    encoding:'utf8',env:{HOME:lab,KA_HOME:repo,XDG_CONFIG_HOME:lab,PATH:lab+':/usr/bin:/bin'}})
  assert.equal(r.status,0,r.stderr)
  const [entry,...args]=r.stdout.trim().split('\n')
  assert.equal(join(entry),join(repo,'workshop/ops/runtimes/antigravity/host.mjs'))
  assert.deepEqual(args,['mate-a',lab,'--model','gemini-test'])
})
