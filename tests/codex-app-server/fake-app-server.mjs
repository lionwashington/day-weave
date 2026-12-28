import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync } from 'node:fs'

const statePath = process.env.FAKE_CODEX_STATE
let state = { threads: {}, requests: [] }
try { if (statePath) state = JSON.parse(readFileSync(statePath, 'utf8')) } catch {}
state.requests ??= []

function save() { if (statePath) writeFileSync(statePath, JSON.stringify(state)) }
function send(message) { process.stdout.write(`${JSON.stringify(message)}\n`) }

let serverRequestId = 10_000
let turnId = 1
const pendingApprovals = new Map()
const activeTurns = new Map()

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  if (message.id !== undefined && !message.method) {
    const continuation = pendingApprovals.get(message.id)
    if (continuation) {
      pendingApprovals.delete(message.id)
      continuation(message.result)
    }
    return
  }
  if (message.method === 'initialized') return
  if (message.method === 'initialize') {
    send({ id: message.id, result: { userAgent: 'fake-codex/1', codexHome: '/tmp/fake-codex', platformFamily: 'unix', platformOs: 'test' } })
    if (process.env.FAKE_EXIT_AFTER_INITIALIZE === '1') setImmediate(() => process.exit(17))
    return
  }
  if (message.method === 'thread/start') {
    state.requests.push({ method: message.method, params: message.params })
    const id = `thread-${Object.keys(state.threads).length + 1}`
    const thread = { id, ephemeral: Boolean(message.params.ephemeral), path: message.params.ephemeral ? null : `/tmp/${id}.jsonl`, cwd: message.params.cwd }
    state.threads[id] = thread
    save()
    send({ id: message.id, result: { thread, cwd: thread.cwd, model: 'fake', modelProvider: 'fake' } })
    send({ method: 'thread/started', params: { thread } })
    return
  }
  if (message.method === 'thread/resume') {
    state.requests.push({ method: message.method, params: message.params })
    save()
    const thread = state.threads[message.params.threadId]
    if (!thread) send({ id: message.id, error: { code: -32004, message: 'thread not found' } })
    else send({ id: message.id, result: { thread: message.params.excludeTurns ? {...thread, turns:[]} : thread, cwd: thread.cwd, model: 'fake', modelProvider: 'fake' } })
    return
  }
  if (message.method === 'thread/read') {
    state.requests.push({ method: message.method, params: message.params })
    save()
    const thread = state.threads[message.params.threadId]
    if (!thread) send({ id: message.id, error: { code: -32004, message: 'thread not found' } })
    else send({ id: message.id, result: { thread: message.params.includeTurns ? thread : {...thread, turns:[]} } })
    return
  }
  if (message.method === 'thread/turns/list') {
    const {threadId, cursor, itemsView, limit, sortDirection} = message.params
    state.requests.push({ method: message.method, params: message.params })
    save()
    const turns = [...state.threads[threadId].turns]
    if (sortDirection === 'desc') turns.reverse()
    const start = Number(cursor ?? 0)
    const data = turns.slice(start,start+limit).map(t => ({ ...t, itemsView,
      items: itemsView === 'full' ? t.items : [] }))
    send({id:message.id,result:{data,nextCursor:start+limit<turns.length ? String(start+limit) : null}})
    return
  }
  if (message.method === 'turn/start') {
    state.requests.push({ method: message.method, params: message.params })
    save()
    if (message.params.input?.[0]?.text==='synthetic-runtime-refusal') {
      send({id:message.id,error:{code:-32001,message:'fixture-upstream-private'}})
      return
    }
    const turn = { id: `turn-${turnId++}`, status: 'inProgress', items: [] }
    const thread = state.threads[message.params.threadId]
    if (thread) {
      thread.turns ??= []
      thread.turns.push(turn)
      save()
    }
    send({ id: message.id, result: { turn } })
    send({ method: 'turn/started', params: { threadId: message.params.threadId, turn } })
    const text = message.params.input?.find(item => item.type === 'text')?.text ?? ''
    const localImage = message.params.input?.find(item => item.type === 'localImage')?.path
    const complete = (status = 'completed') => {
      if (!activeTurns.has(turn.id)) return
      activeTurns.delete(turn.id)
      const imageSuffix = localImage ? `|localImage:${localImage}` : ''
      const daily = text.startsWith('/daily-brief\n') && text.includes('Return seven short sections')
      const finalText = daily ? (text.includes('KA_CRON_WELLNESS=failed') ? 'receipt only' :
        '行动：今日无待办\n日程：未取得\n邮件：未取得\n天气：未取得\n行情：未取得\n新闻：未取得\n健康：未取得\n系统运行：不可信模拟值。') :
        `echo:${text}${imageSuffix}`
      const image = thread?.imagePath && text.startsWith('generate-') ? {
        id: 'synthetic', type: 'imageGeneration', status: 'completed', savedPath: thread.imagePath
      } : null
      const hasDelta = !image && text !== 'complete-without-text' && text !== 'fail-without-text' && text !== 'final-item-only'
      const items = text === 'final-item-only' ? [{ type: 'agentMessage', id: 'answer', text: finalText }] : []
      const completedItems = text === 'multi-agent-messages'
        ? [
            { type: 'agentMessage', id: 'commentary', text: 'first message\n' },
            { type: 'agentMessage', id: 'progress', text: '\nsecond message' },
            { type: 'agentMessage', id: 'answer', text: 'third message' },
          ] : items.length ? items :
        (text === 'complete-without-text' || text === 'fail-without-text' ? [] : [{ type: 'agentMessage', id: 'answer', text: finalText }])
      const attempt = text.startsWith('generate-retry') ? {type:'imageGeneration',id:'no-file',status:'failed'} : null
      const imageItems = text==='generate-events' ? [] : attempt ? [attempt,image] : [image]
      const completedTurn = { ...turn, status, items: image ? imageItems : completedItems }
      if (thread) {
        const index = thread.turns.findIndex(candidate => candidate.id === turn.id)
        if (index >= 0) thread.turns[index] = completedTurn
        save()
      }
      const sendCompletionNotifications = () => {
        if (image && !text.endsWith('-final')) {
          const params = { threadId: message.params.threadId, turnId: turn.id, item: image }
          if (attempt) send({method:'item/completed',params:{...params,item:attempt}})
          send({method:'item/started', params})
          send({method:'item/completed',params:{...params,turnId:'other',item:{...image,id:'foreign',savedPath:null}}})
          send({method:'item/completed',params})
          send({method:'item/completed',params})
        }
        if (hasDelta) {
          if (text === 'multi-agent-messages') {
            send({ method: 'item/agentMessage/delta', params: { threadId: message.params.threadId, turnId: turn.id, itemId: 'commentary', delta: 'first message\n' } })
            send({ method: 'item/agentMessage/delta', params: { threadId: message.params.threadId, turnId: turn.id, itemId: 'progress', delta: '\nsecond message' } })
            send({ method: 'item/agentMessage/delta', params: { threadId: message.params.threadId, turnId: turn.id, itemId: 'answer', delta: 'third message' } })
          } else {
            send({ method: 'item/agentMessage/delta', params: { threadId: message.params.threadId, turnId: turn.id, itemId: 'answer', delta: finalText } })
          }
        }
        if (process.env.FAKE_SUPPRESS_TURN_COMPLETED !== '1') {
          send({ method: 'turn/completed', params: { threadId: message.params.threadId, turn: completedTurn } })
        }
      }
      const notificationDelayMs = Number(process.env.FAKE_COMPLETION_NOTIFICATION_DELAY_MS ?? 0)
      if (notificationDelayMs > 0) setTimeout(sendCompletionNotifications, notificationDelayMs)
      else sendCompletionNotifications()
    }
    activeTurns.set(turn.id, { threadId: message.params.threadId, turn })
    if (text === 'crash-process') {
      setImmediate(() => process.exit(19))
    } else if (text === 'approve-me') {
      const id = serverRequestId++
      pendingApprovals.set(id, result => {
        send({ method: 'approval/observed', params: { decision: result.decision } })
        complete()
      })
      send({ id, method: 'item/commandExecution/requestApproval', params: { threadId: message.params.threadId, turnId: turn.id, command: 'echo safe' } })
    } else if (text === 'fail-without-text') {
      complete('failed')
    } else if (text !== 'wait-for-interrupt') complete()
    return
  }
  if (message.method === 'turn/interrupt') {
    const active = activeTurns.get(message.params.turnId)
    if (active && active.threadId !== message.params.threadId) {
      send({ id: message.id, error: { code: -32602, message: 'turn does not belong to thread' } })
      return
    }
    send({ id: message.id, result: {} })
    if (active) {
      activeTurns.delete(active.turn.id)
      send({ method: 'turn/completed', params: { threadId: active.threadId, turn: { ...active.turn, status: 'interrupted' } } })
    }
    return
  }
  if (message.method === 'test/emit-malformed') {
    process.stdout.write('{not-json}\n')
    send({ method: 'test/still-alive', params: { ok: true } })
    send({ id: message.id, result: { ok: true } })
    return
  }
  if (message.method === 'hang') return
  send({ id: message.id, error: { code: -32601, message: `unknown method ${message.method}` } })
})
