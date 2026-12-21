// A supervised stdio transport for native clients without HTTP-over-Unix.
// Forward the protocol unchanged (including notifications, pings and SSE).
import { sessionRelay, SessionGone, openInbox } from './local-session.mjs'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { localFetch, configured, check, credential } from '../ops/local-auth.mjs'

async function run() {
  const [role, name, mode] = process.argv.slice(2)
  check(configured())
  credential()
  const url = new URL('http://localhost/mcp')
  if (role === 'channel') {
    check(/^[a-z0-9_-]{1,64}$/.test(name || '') && ['consumer','tools'].includes(mode))
    url.searchParams.set('name',name)
    url.searchParams.set('mode',mode)
  } else check(role === 'kb' && !name)
  const local = new StdioServerTransport()
  const create = () => new StreamableHTTPClientTransport(url, {
    fetch: async (url,init) => {
      const connect = () => {
        check(configured())
        return localFetch(role,url,init)
      }
      if (mode === 'consumer' && init?.method === 'GET') {
        return openInbox(connect, init.signal)
      }
      const response = await connect()
      if (response.status === 404 && init?.method === 'POST') {
        const body = await response.clone().json().catch(()=>null)
        if (body?.error?.code === -32001 && body.error.message === 'Session not found; please reinitialize') {
          await response.body?.cancel()
          throw new SessionGone()
        }
      }
      return response
    },
    requestInit: {redirect:'error'},
  })
  const remote = sessionRelay(role, create, m => local.send(m).catch(()=>process.exit(1)))
  local.onmessage = m => {
    remote.send(m).catch(()=>{
      if (m.method && 'id' in m) local.send({jsonrpc:'2.0',id:m.id,
        error:{code:-32000,message:'Local MCP unavailable; check ka auth status and service readiness'}})
    })
  }
  const stop = async () => {
    setTimeout(()=>process.exit(0),1000).unref()
    await remote.close()
    process.exit(0)
  }
  process.stdin.once('end',stop)
  process.once('SIGTERM',stop)
  await remote.start()
  await local.start()
}
run().catch(()=>{console.error('Local MCP initialization failed');process.exit(1)})
