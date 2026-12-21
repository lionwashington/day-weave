// The same gateway used by ACP. No subscription process or external writes.
import {startGateway} from '../../workshop/ops/runtimes/antigravity/tool-gateway.mjs'
import {dep} from '../../workshop/ops/runtimes/antigravity/deps.mjs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
const {Client}=dep('@modelcontextprotocol/sdk/client/index.js')
const {StreamableHTTPClientTransport}=dep('@modelcontextprotocol/sdk/client/streamableHttp.js')
const root=process.env.KA_HOME
const gateway=await startGateway({cwd:join(root,'memory'),ka:root,home:join(root,'agy'),
  policy:{version:1,sources:[
    {type:'http',url:'http://127.0.0.1:1/mcp?name=sample&mode=tools',read:['list_channels'],confirm:['reply']},
    {type:'http',url:'http://127.0.0.1:2/mcp',read:['kb_read_topic']},
  ]}})
const [s]=gateway.servers
const client=new Client({name:'fake-acp',version:'1'},{capabilities:{}})
try{
  const headers=Object.fromEntries(s.headers.map(({name,value})=>[name,value]))
  await client.connect(new StreamableHTTPClientTransport(new URL(s.url),{requestInit:{headers}}))
  assert.equal((await client.listTools()).tools.length,3)
  for(const [name,args,word] of [['kb_read_topic',{topic:'shared'},process.argv[2]],['list_channels',{},'main']]){
    const r=await client.callTool({name,arguments:args})
    assert.ok(!r.isError && r.content[0].text.includes(word))
  }
  const rejected=await client.callTool({name:'reply',arguments:{chat_id:'1',text:'not sent'}})
  assert.ok(rejected.isError && rejected.content[0].text.includes('not executed'))
} finally {await client.close();await gateway.close()}
