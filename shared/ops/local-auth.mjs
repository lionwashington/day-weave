// One installation, one private transport. Presence of either directory is
// sticky: damaged/missing key material must never select legacy TCP.
import { constants, closeSync, fstatSync, openSync, readFileSync, realpathSync,
  lstatSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { createConnection } from 'node:net'
import { request } from 'node:http'
import { Readable } from 'node:stream'
import { timingSafeEqual } from 'node:crypto'

export function paths(env = process.env) {
  const root = env.KA_HOME || join(homedir(), '.knowledge-assistant')
  const config = env.KA_CONFIG_DIR || join(root, 'config')
  const state = env.KA_STATE_DIR || join(root, 'state')
  return {root,config,state,keys:join(config,'local-auth'),run:join(state,'local-auth')}
}
export function stat(path) {
  try { return lstatSync(path) } catch (e) { if (e.code !== 'ENOENT') throw e }
}
export function check(ok) {
  if (!ok) throw Error('local authentication unavailable; check ka auth status')
}
export function directory(path, privateOnly = true) {
  const d = stat(path)
  check(isAbsolute(path) && d?.isDirectory() && realpathSync(path) === path &&
    d.uid === process.getuid() && (privateOnly ? (d.mode & 0o777) === 0o700 : !(d.mode & 0o022)))
}
export function configured(p = paths()) {
  return Boolean(stat(p.keys) || stat(p.run))
}
export function address(p, role) {
  check(role === 'channel' || role === 'kb')
  const path = join(p.run, role+'.sock')
  check(Buffer.byteLength(path) < 104)
  return path
}
export function credential(p = paths()) {
  directory(p.config,false)
  directory(p.state,false)
  directory(p.keys)
  directory(p.run)
  const fd = openSync(join(p.keys,'key'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    check(s.isFile() && s.uid === process.getuid() && s.nlink === 1 &&
      (s.mode & 0o777) === 0o600 && s.size === 87)
    const line = readFileSync(fd,'utf8')
    check(/^Authorization: Bearer [0-9a-f]{64}\n$/.test(line))
    return line.slice(15,-1)
  } finally { closeSync(fd) }
}

// Read on each request, not just at daemon startup. Replacement is atomic.
export function installGate(app, role) {
  const p = paths()
  if (!configured(p)) return null
  credential(p)
  const path = address(p,role)
  app.locals.privateProtocol = 'ka-local-v1'
  app.use((req,res,next) => {
    let ok = false
    try {
      const actual = Buffer.from(req.headers.authorization ?? '')
      const expected = Buffer.from(credential(p))
      ok = req.socket.server.address() === path && req.headers.host === 'localhost' &&
        req.headers.origin === undefined && req.headersDistinct.authorization?.length === 1 &&
        actual.length === expected.length && timingSafeEqual(actual,expected)
    } catch { /* Do not disclose which credential check failed. */ }
    if (!ok) return res.writeHead(403,{'cache-control':'no-store'}).end()
    next()
  })
  return path
}

// Reclaim only a refused, unchanged socket in this installation's private
// directory. A live or ambiguous owner is always retained.
export function listen(app, path, port, host, ready, fail) {
  if (!path) return app.listen(port,host,ready).on('error',fail)
  const server = app.listen(path)
  server.once('listening',ready)
  const retry = err => {
    server.on('error',fail)
    if (err.code !== 'EADDRINUSE') return server.emit('error',err)
    const first = stat(path)
    if (!first?.isSocket() || first.uid !== process.getuid()) return server.emit('error',err)
    const peer = createConnection(path)
    peer.setTimeout(1500,()=>peer.destroy(Error('socket busy')))
    peer.once('connect',()=>{peer.destroy();server.emit('error',err)})
    peer.once('error',e=>{
      const current=stat(path)
      if (e.code !== 'ECONNREFUSED' || first.ino !== current?.ino || first.dev !== current?.dev)
        return server.emit('error',err)
      unlinkSync(path)
      server.listen(path)
    })
  }
  server.once('error',retry)
  server.once('listening',()=>{if (server.listeners('error').includes(retry)) server.off('error',retry).on('error',fail)})
  return server
}

// Node clients only ever pass a *role*, never a socket or credential URL.
export function localOptions(role,p=paths()) {
  const socketPath=address(p,role)
  const key=credential(p)
  const s=stat(socketPath)
  if (!s) throw Object.assign(Error('local listener not ready'), {code:'ENOENT'})
  check(s.isSocket() && s.uid===process.getuid())
  return { socketPath, headers:{host:'localhost',authorization:key} }
}

export async function localFetch(role,input,init={},p=paths()) {
  if (!configured(p)) return fetch(input,{...init,redirect:'error'})
  const u=new URL(input)
  check(u.protocol==='http:' && ['127.0.0.1','[::1]','localhost'].includes(u.hostname) &&
    !u.username && !u.password && (u.pathname==='/mcp'||u.pathname.startsWith('/api/')))
  const options=localOptions(role,p)
  const h=new Headers(init.headers)
  for(const [k,v] of Object.entries(options.headers)) h.set(k,v)
  return new Promise((resolve,reject)=>{
    const req=request({socketPath:options.socketPath, path:u.pathname+u.search, method:init.method||'GET',
      agent:false,signal:init.signal,headers:Object.fromEntries(h)},res=>{
      const status=res.statusCode
      if(status<200 || status>=300 && status<400){
        res.destroy(); reject(Error('local redirect refused'));return
      }
      const empty=[204,205,304].includes(status)||init.method==='HEAD'
      if(empty)res.resume()
      resolve(new Response(empty?null:Readable.toWeb(res),{status,headers:res.headers}))
    })
    req.on('error',reject)
    req.end(init.body)
  })
}
