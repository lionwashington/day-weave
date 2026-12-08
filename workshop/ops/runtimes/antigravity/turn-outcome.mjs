// Turn-local receipts. Only fixed operation names/statuses may leave the host.
const names={command:'本机 Shell 命令',read:'读取文件',tool:'工具操作',gmail_send:'发送邮件',calendar_create:'创建日历事件',calendar_update:'更新日历事件',calendar_delete:'删除日历事件',todo_update:'更改待办',kitchen_record:'记录厨房数据',coros_sync:'同步运动数据',send_to_channel:'发送通道消息'}
const reasons={timeout:'本地控制台未在时限内确认',denied:'本地控制台已拒绝',remote_denied:'Telegram 未授权',remote_timeout:'Telegram 确认已过期',disconnected:'确认通道断开',overlap:'已有另一项审批在等待',invalid:'未取得有效且可完整审阅的变更',stale:'看板已变化或无法重新核验，请重新读取',unchanged:'与当前记录相同，无需写入'}
export function receipts(){
 const seen=new Set()
 return {
  add(operation,outcome){
   const label=Object.hasOwn(names,operation)?names[operation]:names.tool
   const msg=outcome==='already_attempted'?'本轮已尝试回传结果，未重复发送。':
    Object.hasOwn(reasons,outcome)?'有一步未执行：'+label+'（'+reasons[outcome]+'）。':
    outcome==='failed'?'未取得成功回执：'+label+'；请先核实结果，不会自动重试。':
    outcome==='success'?'已收到成功回执：'+label+'。':null
   if(msg)seen.add(msg)
  },
  final(body,interrupted=false){
   const text=body.trim(),problems=[...seen].filter(s=>!s.startsWith('已收到')),notes=problems.length||!text||interrupted?[...seen]:[]
   if(interrupted)notes.push('模型未完成答复，本轮没有自动重试。你可以继续发消息。')
   if(!text&&!notes.length)notes.push('模型未返回正文，本轮没有自动重试。你可以继续发消息。')
   return {partial:interrupted||!text||problems.length>0,suffix:notes.join('\n'),text:[text,...notes].filter(Boolean).join('\n\n')}
  },
  get notice(){return [...seen].join('\n')},
  get observed(){return seen.size>0}
 }
}
