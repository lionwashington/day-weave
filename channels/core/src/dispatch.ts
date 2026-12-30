// Notification fan-out + cc-loop guard — platform-independent. Extracted verbatim
// from telegram-channel/server.ts. The platform-specific dispatch wrapper (route-
// miss notice, typing ACK) stays in the daemon and calls fanout() here.
import {useInbox,publish,releaseDownloads} from './copyparty.ts'
import { log } from './log.ts'
import { counters } from './counters.ts'
import { transfers } from './transfer.ts'
import { ownerTurn } from './outbound.ts'
import { parseTurnCommand } from './turn-queue.ts'
import { type Session, sessionsOf, allSessions, resolveTargetToName } from './sessions.ts'
import { resolveTargetList } from './routing.ts'
import type { Platform } from './platform.ts'
import { onlineTargetListStr, runtimeFailureReason, runtimeTargetOf, targetCount, targetNames, totalTargetCount, type RuntimeAttachment } from './targets.ts'

function attachmentMeta(metaBase: Record<string, unknown>, attachments: RuntimeAttachment[]): Record<string, unknown> {
  if (!attachments.length) return metaBase
  const indexed: Record<string, unknown> = { ...metaBase, attachment_count: attachments.length }
  attachments.forEach((attachment, index) => {
    indexed[`attachment_${index + 1}_path`] = attachment.path
    indexed[`attachment_${index + 1}_kind`] = attachment.kind
    if (attachment.messageId) indexed[`attachment_${index + 1}_message_id`] = attachment.messageId
  })
  // Compatibility for consumers that only understand the original singular fields.
  indexed.attachment_path ??= attachments[0].path
  indexed.attachment_kind ??= attachments[0].kind
  return indexed
}

// Lightweight cc loop guard: if the same (from→to) channel pair exchanges more
// than CC_LOOP_MAX dispatches within CC_LOOP_WINDOW_MS, log a warning so a
// runaway auto-reply loop is visible after the fact. NO hard block (MVP) — real
// prevention is the consumer instructions ("don't reflexively bounce").
export const CC_LOOP_WINDOW_MS = 2000
export const CC_LOOP_MAX = 5
const ccLoopHits = new Map<string, number[]>()

export function ccLoopGuard(from: string, to: string): void {
  const key = `${from}>${to}`
  const now = Date.now()
  const arr = (ccLoopHits.get(key) ?? []).filter(t => now - t < CC_LOOP_WINDOW_MS)
  arr.push(now)
  ccLoopHits.set(key, arr)
  if (arr.length > CC_LOOP_MAX) {
    log(`WARN cc-loop: ${key} ${arr.length} dispatches in <${CC_LOOP_WINDOW_MS}ms — possible auto-reply loop`)
  }
}

// Dispatch one inbound (owner) message to every same-name session. On route-miss
// (no session for the target) notify the owner via the platform; on success fire
// the platform's optional delivery ACK (e.g. Telegram typing). Shared by every
// platform's inbound loop — the platform-specific I/O crosses the Platform iface.
export async function dispatch(
  platform: Platform,
  targetName: string,
  content: string,
  metaBase: Record<string, unknown>,
): Promise<void> {
  const targets = targetName === 'all' ? allSessions() : sessionsOf(targetName)

  // No session for this target → notify the human in the ORIGINATING chat (skip
  // broadcast-to-none). metaBase.chat_id is where the message came from: telegram's
  // owner DM, or the lark group — correct feedback target for both.
  if (targets.length === 0) {
    if (targetName === 'all') return
    const online = onlineTargetListStr()
    log(`route miss: target=${targetName}, online=${online}`)
    counters.routeMiss++
    const replyTo = String(metaBase.chat_id ?? '')
    if (replyTo) {
      await platform.send(
        replyTo,
        `⚠️ channel "${targetName}" is offline\nOnline channels: ${online}\n(message ack'd; target by name or number, e.g. \`to main:\` / \`to 1:\`)`,
      )
    }
    return
  }

  log(`dispatch → "${targetName}" [${targets.length} sess] (${content.length} chars)`)
  counters.dispatches++
  if (!await fanout(targets, content, metaBase, targetName)) return

  // Lightweight delivery ACK (platform-optional, fire-and-forget): the message
  // reached ≥1 live session. Only on the inbound path (this fn); CC↔CC calls
  // fanout() directly and is intentionally not ACK'd. Accuracy relies on the
  // probe loop reaping dead sessions so we don't ACK a phantom delivery.
  const ackChatId = metaBase.chat_id
  if (ackChatId !== undefined && ackChatId !== null && ackChatId !== '') {
    platform.ackDelivery?.(String(ackChatId))
  }
}

// Dispatch one inbound (owner) message to a LIST of targets (multi-target routing).
// Resolves each via resolveTargetList: online targets get the message (fanned out per
// channel, deduped); offline/unknown targets are collected and reported back to the
// originating chat in ONE consolidated "not found" notice. `all` broadcasts. This is
// the multi-target replacement for the platform inbound path; a single target is just a
// 1-element list.
export async function dispatchTargets(
  platform: Platform,
  rawTargets: string[],
  content: string,
  metaBase: Record<string, unknown>,
  attachments: RuntimeAttachment[] = [],
): Promise<void> {
  try {
    await route(platform,rawTargets,content,metaBase,attachments)
  } finally {
    if(useInbox)await releaseDownloads(attachments)
  }
}

async function route(platform:Platform,rawTargets:string[],content:string,metaBase:Record<string,unknown>,attachments:RuntimeAttachment[]){
  const sent:string[]=[]
  async function send(name:string, routed:string){
    let files=attachments
    if(useInbox && attachments.length){
      try{files=await publish(name,attachments)}
      catch{
        log('attachment delivery blocked for '+name)
        if(metaBase.chat_id)await platform.send(String(metaBase.chat_id),
          '⚠️ '+name+'：未投递本次附件。请检查收件箱服务、容量及该 mate 的只读挂载后重发。')
        return
      }
    }
    if (await deliverToTarget(name,content,attachmentMeta(metaBase,files),routed,files)) sent.push(name)
  }
  // Sticky-routing escape hatch: a bare owner message with no remembered target
  // (first ever, or after the last target went away) arrives as an EMPTY list.
  // Nothing to deliver to — don't silently default. Ask the owner to pick a
  // channel and show who is online. (Explicit-but-offline targets fall through to
  // the resolveTargetList "not found" path below, which is the same prompt.)
  if (rawTargets.length === 0) {
    const replyTo = String(metaBase.chat_id ?? '')
    if (replyTo) {
      counters.routeMiss++
      await platform.send(
        replyTo,
        `⚠️ no target remembered — reply with \`to <channel>:\` to pick one\nOnline channels: ${onlineTargetListStr()}`,
      )
    }
    return
  }

  const { deliver, notFound } = resolveTargetList(
    rawTargets,
    resolveTargetToName,
    name => targetCount(name) > 0,
  )

  // Control is not model input. Only the platform's authenticated single
  // owner route can invoke it, never MCP fanout, cron, a file or a broadcast.
  const command = !metaBase.literal_text && parseTurnCommand(content)
  if (command && deliver.length) {
    const source = {content,meta:Object.fromEntries(Object.entries(metaBase).map(([k,v])=>[k,String(v)]))}
    const {chat_id} = source.meta
    if (!chat_id || !ownerTurn(platform.name,source)) return
    const name = deliver[0]
    const target = runtimeTargetOf(name)
    let response: string
    if (rawTargets.length !== 1 || name === 'all' || attachments.length || metaBase.attachment_path) {
      response = '控制命令仅支持单个 mate 的纯文字消息，未执行。'
    } else if (!target?.controlTurn) {
      response = name + '：当前不支持控制命令，未执行。'
    } else {
      response = name + '：' + target.controlTurn(command,source,platform.name)
    }
    if (await platform.send(chat_id,response)) counters.repliesFailed++
    return
  }

  // All adapters have already applied the shared sticky routing rule. A bare
  // selector changes the destination but is not an empty model turn. Let a
  // missing single target fall through to the common offline response.
  if (!content.trim() && !attachments.length && metaBase.chat_id && !metaBase.attachment_path) {
    if (rawTargets.length > 1 || rawTargets[0] === 'all') {
      await platform.send(String(metaBase.chat_id), '多目标或广播需要正文或附件，后续消息的接收对象未变。')
      return
    }
    if (deliver.length === 1 && deliver[0] !== 'all') {
      await platform.send(String(metaBase.chat_id), '已切换到 '+deliver[0]+'。后续消息和附件将发给它。')
      return
    }
  }

  let delivered = 0
  if (deliver.length === 1 && deliver[0] === 'all') {
    const count = totalTargetCount()
    if (count > 0) {
      log(`dispatch → all [${count} targets] (${content.length} chars)`)
      counters.dispatches++
      await Promise.allSettled(targetNames().map(name => send(name, 'all')))
      delivered = sent.length
    }
  } else {
    for (const name of deliver) {
      const count = targetCount(name)
      if (count === 0) continue
      log(`dispatch → "${name}" [${count} targets] (${content.length} chars)`)
      counters.dispatches++
      await send(name,name)
      delivered = sent.length
    }
  }

  // Consolidated not-found feedback to the originating chat (skip when nothing missed).
  if (notFound.length > 0) {
    counters.routeMiss++
    const replyTo = String(metaBase.chat_id ?? '')
    if (replyTo) {
      const deliveredNote = sent.length > 0 ? `\nDelivered to: ${sent.join(', ')}` : ''
      await platform.send(
        replyTo,
        `⚠️ not found: ${notFound.join(', ')}\nOnline channels: ${onlineTargetListStr()}${deliveredNote}\n(target by name or number, comma-separated for several, e.g. \`to main, 2\`)`,
      )
    }
  }

  // Delivery ACK once if anything was delivered (same policy as single-target dispatch).
  if (delivered > 0) {
    const ackChatId = metaBase.chat_id
    if (ackChatId !== undefined && ackChatId !== null && ackChatId !== '') {
      platform.ackDelivery?.(String(ackChatId))
    }
  }
}

export async function deliverToTarget(
  name: string,
  content: string,
  metaBase: Record<string, unknown>,
  routedTarget: string,
  attachments: RuntimeAttachment[] = [],
): Promise<boolean> {
  const sessions = sessionsOf(name)
  const runtime = runtimeTargetOf(name)
  let submitted = false
  const normalizedMeta = Object.fromEntries(
    Object.entries({ ...metaBase, channel_name: name, routed_target: routedTarget })
      .map(([key, value]) => [key, String(value)]),
  )
  if (runtime) {
    const message = attachments.length
      ? { content, meta: normalizedMeta, attachments }
      : { content, meta: normalizedMeta }
    // Dispatch does not await the model turn. Keep the reservation guard
    // active until the runtime finishes even if its busy flag lags.
    void transfers.track(async () => {
      const work = runtime.deliver(message)
      submitted = true
      try { await work }
      catch (error) { submitted = false; throw error }
    }).catch(error => log(`runtime delivery failed for ${name}: ${runtimeFailureReason(error)}`))
    // Observe an immediate rejection (e.g. a failed switch-buffer write).
    // A queued turn can run for hours and is NOT a completion receipt.
    await Promise.resolve()
  }
  if (sessions.length && await fanout(sessions, content, metaBase, routedTarget)) return true
  return submitted
}

// Deliver one notification to every session in `targets`, in PARALLEL with a
// per-send 5s timeout — a dormant/half-dead session must not block delivery to
// the live consumer-bound session behind it (head-of-line bug). Shared by the
// platform inbound path (dispatch) and the CC↔CC path (send_to_channel) so the
// 🔴 meta-all-String() invariant lives in ONE place (a numeric/object meta field
// makes the dev-channels consumer silently drop the whole notification).
export async function fanout(
  targets: Session[],
  content: string,
  metaBase: Record<string, unknown>,
  targetName: string,
): Promise<boolean> {
  const results = await Promise.all(targets.map(async sess => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        sess.server.notification({
          method: 'notifications/claude/channel',
          params: {
            content,
            meta: Object.fromEntries(
              Object.entries({ ...metaBase, channel_name: sess.name, routed_target: targetName })
                .map(([k, v]) => [k, String(v)]),
            ),
          },
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('notify timeout 5s')), 5000)
        }),
      ])
      return true
    } catch {
      log(`notification unconfirmed for ${sess.name} (probe loop will reap)`)
      return false
    } finally {
      clearTimeout(timer)
    }
  }))
  return results.some(Boolean)
}
