// This synthetic MCP client runs INSIDE the isolated tmux pane under test.
import {existsSync} from 'node:fs'
import {connectClient} from '../../../channels/telegram/tests/harness.ts'
const [port,ready]=process.argv.slice(2)
for(let i=0;!existsSync(ready)&&i<200;i++)await new Promise(r=>setTimeout(r,25))
if(!existsSync(ready))throw Error('isolated pane not tagged')
const peer=await connectClient(port,'other-mate',true)
try{await peer.client.callTool({name:'send_to_channel',arguments:{target:'fixture',text:'SCENARIO:peer-shell'}})}
finally{await peer.close()}
