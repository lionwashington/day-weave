import type { AppServerClient } from './app-server-client.ts'

// Never substitute the newest turn for an accepted turn ID. The same thread
// can receive console input while Channel is disconnected.
const MAX_PAGES = 8
export class TurnLookupUnsupported extends Error {
  constructor() { super('Codex App Server does not support bounded turn lookup') }
}

export async function readBoundTurn(
  client: Pick<AppServerClient, 'request'>, threadId: string, turnId: string,
  stopped: () => boolean, deadline: number, skipActive = false,
) {
  const timeout = () => Math.min(10_000, Math.max(1, deadline - Date.now()))
  const done = () => stopped() || Date.now() >= deadline
  if (done()) return
  const { thread } = await client.request('thread/read', { threadId, includeTurns: false }, timeout())
  if (done() || thread?.id !== threadId) return
  // A quiet but still active model needs no history at all. Reconnects and
  // observed TUI takeovers still need to identify which turn is active.
  if (skipActive && thread.status?.type === 'active') return
  const snapshot = { id: threadId, status: thread.status, turns: [] as {id:string; status:string}[] }
  let cursor: string | undefined
  const visited = new Set<string>()
  const page = async (itemsView: 'notLoaded' | 'full') => {
    try {
      return await client.request('thread/turns/list', {
        threadId, limit: 1, sortDirection: 'desc', itemsView, cursor,
      }, timeout())
    } catch (error: any) {
      if (error?.code === -32601 || error?.code === -32602) {
        // On older servers keep listening to a live, subscribed thread.
        // If it goes idle and no notification came, surface the limitation.
        if (thread.status?.type === 'active') return null
        throw new TurnLookupUnsupported()
      }
      throw error
    }
  }
  for (let n = 0; n < MAX_PAGES && !done(); n++) {
    const header = await page('notLoaded')
    if (header === null) return {thread:snapshot, turn:undefined}
    if (done() || header?.data?.length !== 1) return
    const head = header.data[0]
    if (!head?.id) return
    if (head.id === turnId) {
      const status = head.status
      if (status === 'inProgress' || status === 'failed' || status === 'interrupted')
        return { thread: snapshot, turn: { id: turnId, status, items: [] } }
      if (status !== 'completed') return
      // Summary omits generated images. Read ONE completed turn, recheck
      // identity after pagination races and never retain inline image bytes.
      const detail = await page('full')
      if (done() || detail?.data?.length !== 1) return
      const turn = detail.data[0]
      if (turn?.id !== turnId || turn.status !== status || !Array.isArray(turn.items)) return
      const items = []
      for (const item of turn.items) {
        if (item?.type === 'agentMessage') items.push({type:item.type, text:item.text, phase:item.phase})
        if (item?.type === 'imageGeneration')
          items.push({type:item.type, id:item.id, status:item.status, savedPath:item.savedPath})
      }
      return { thread: snapshot, turn: { id: turnId, status, items } }
    }
    if (head.status === 'inProgress') snapshot.turns.push({id:head.id, status:head.status})
    cursor = header.nextCursor
    if (!cursor || typeof cursor !== 'string' || visited.has(cursor)) return
    visited.add(cursor)
  }
}
