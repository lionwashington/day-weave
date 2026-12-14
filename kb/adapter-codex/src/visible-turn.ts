import type { ConversationMessage } from '@ka/core'

export interface RolloutRecord {
  timestamp?: string
  type?: string
  payload?: {
    type?: string
    message?: unknown
    role?: string
    content?: unknown
    phase?: string
    turn_id?: string
  }
}

// Codex may persist the same messages twice, or only persist response items.
// Decide per task and per role, never by globally deduplicating message text.
export class VisibleTurn {
  private items: { event: boolean; message: ConversationMessage }[] = []

  add(record: RolloutRecord) {
    const p = record.payload
    if (!p) return
    const event = record.type === 'event_msg'
    let role: 'user' | 'assistant'
    let text: string
    if (event) {
      if (p.type !== 'user_message' && p.type !== 'agent_message') return
      if (typeof p.message !== 'string') return
      role = p.type === 'user_message' ? 'user' : 'assistant'
      if (role === 'assistant' && p.phase && p.phase !== 'final_answer') return
      text = p.message
    } else {
      if (record.type !== 'response_item' || p.type !== 'message' || !Array.isArray(p.content)) return
      if (p.role !== 'user' && !(p.role === 'assistant' && p.phase === 'final_answer')) return
      role = p.role
      const kind = role === 'user' ? 'input_text' : 'output_text'
      text = p.content.filter(part => part?.type === kind && typeof part.text === 'string')
        .map(part => part.text).join('\n')
    }
    if (role === 'user') {
      if (/^\s*(?:# AGENTS\.md instructions for |<(?:environment_context|permissions instructions|user_instructions|hook_prompt|turn_aborted|subagent_notification|INSTRUCTIONS)\b)/i.test(text)) return
      text = text.split(/\n\nLocal attachment path(?:s \(ordered\))?:/)[0]
    }
    if (!text.trim()) return
    const timestamp = typeof record.timestamp === 'string' ? record.timestamp : ''
    this.items.push({event, message: {role, content: text, timestamp}})
  }

  flush(out: ConversationMessage[]) {
    const roles = new Set(this.items.filter(x => x.event).map(x => x.message.role))
    for (const {event, message} of this.items) {
      if (event || !roles.has(message.role)) out.push(message)
    }
    this.items = []
  }
}
