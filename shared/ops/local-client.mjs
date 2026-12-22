// Generate only non-secret per-process MCP settings. Never print vendor config.
import { existsSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { paths, credential, check } from './local-auth.mjs'

function run() {
  const [vendor,kind,mate,bin] = process.argv.slice(2)
  const p=paths()
  credential(p)
  check(['telegram','lark','whatsapp'].includes(kind) && /^[a-z0-9_-]{1,64}$/.test(mate))
  const script=join(p.root,'shared/cli/dist/local-mcp.mjs')
  check(existsSync(script))
  const env={KA_HOME:p.root, KA_CONFIG_DIR:p.config, KA_STATE_DIR:p.state}
  const channel=kind+'-channel'
  const definitions={
    [channel]:{command:process.execPath,args:[script,'channel',mate,vendor==='cc'?'consumer':'tools'],env}
  }
  if (!existsSync(join(p.config,'kb-disabled')) && existsSync(join(p.root,'kb/mcp/kb/daemon.sh'))) {
    definitions['knowledge-assistant']={command:process.execPath,args:[script,'kb'],env}
  }
  if (vendor==='cc') {
    const file=join(p.run,channel+'-'+mate+'.json')
    const tmp=file+'.'+randomUUID()
    writeFileSync(tmp,JSON.stringify({mcpServers:definitions}),{flag:'wx',mode:0o600})
    try {renameSync(tmp,file)} finally {if(existsSync(tmp))unlinkSync(tmp)}
    console.log(file)
    return
  }
  check(vendor==='codex')
  const servers=JSON.parse(execFileSync(bin,['mcp','list','--json'],{
    encoding:'utf8',timeout:12000,stdio:['ignore','pipe','ignore']}))
  check(Array.isArray(servers))
  const existing=new Set(servers.map(s=>s.name))
  const lines=[]
  // A disabled local KB must not leave the old HTTP client connected to
  // whichever process now owns its former loopback port.
  if(!definitions['knowledge-assistant'] && servers.some(s=>
      s.name==='knowledge-assistant' && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/mcp(?:[/?]|$)/.test(s.transport?.url || ''))){
    lines.push('mcp_servers.knowledge-assistant.enabled=false')
  }
  for(const [name,d] of Object.entries(definitions)){
    let id=name, policy=""
    if(existing.has(name)){ // Keep explicit user tool restrictions on the replacement.
      const old=JSON.parse(execFileSync(bin,['mcp','get',name,'--json'],{
        encoding:'utf8',timeout:12000,stdio:['ignore','pipe','ignore']}))
      check(old.name===name && typeof old.enabled==='boolean')
      if(!old.enabled)continue
      for(const key of ['enabled_tools','disabled_tools']){
        if(old[key]==null)continue
        check(Array.isArray(old[key]) && old[key].every(t=>typeof t==='string'))
        policy+=','+key+'='+JSON.stringify(old[key])
      }
      // Codex merges tables. Mixing old url with new command is invalid.
      lines.push('mcp_servers.'+name+'.enabled=false')
      id='ka-'+name
      check(!existing.has(id))
    }
    const vars=Object.entries(env).map(([k,v])=>k+'='+JSON.stringify(v)).join(',')
    lines.push('mcp_servers.'+id+'={command='+JSON.stringify(d.command)+',args='+
      JSON.stringify(d.args)+policy+',env={'+vars+'}}')
  }
  if (lines.length) console.log(lines.join('\n'))
}
try {run()} catch { console.error('Cannot configure private MCP. Check ka auth status and existing MCP names.');process.exitCode=1 }
