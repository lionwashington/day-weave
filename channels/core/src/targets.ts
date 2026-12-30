import { allSessions, byName, channelNumberOf, sessionsOf } from './sessions.ts'
import type { TurnCommand } from './turn-queue.ts'

// This is an outcome, not a model/ACP failure. No second error reply or replay.
export class DeliveryFailure extends Error {
  readonly delivery: 'unconfirmed' | 'incomplete'
  constructor(delivery: DeliveryFailure['delivery']) {
    super('Channel delivery ' + delivery)
    this.delivery = delivery
  }
}

// RPC errors can contain private prompts, paths and provider bodies. Return
// only fixed categories; never interpolate a provider string at the boundary.
export function runtimeFailureReason(error: unknown): string {
  if (error instanceof DeliveryFailure) return 'Channel delivery ' + error.delivery
  const message = error instanceof Error ? error.message : ''
  if (message === 'Codex WebSocket message exceeds size limit') return 'Codex response too large; not retried'
  if (message === 'Codex App Server does not support bounded turn lookup') return 'Codex turn lookup unavailable; check Codex version; not retried'
  if (/time[ -]?out|timed out/i.test(message)) return 'runtime timed out; outcome unknown, not retried'
  if (/connection (was lost|closed)|EPIPE|ECONNRESET|transport closed|process exited/i.test(message)) return 'runtime connection lost; not retried'
  return 'request incomplete; not retried'
}

export interface RuntimeTargetMessage {
  content: string
  meta: Record<string, string>
  attachments?: RuntimeAttachment[]
}

export interface RuntimeAttachment {
  path: string
  kind: string
  messageId?: string
}

export interface RuntimeTarget {
  readonly name: string
  readonly runtime: string
  deliver(message: RuntimeTargetMessage): Promise<void>
  controlTurn?(command: TurnCommand, source: RuntimeTargetMessage, platform: string): string
  isAlive?(): boolean
  isBusy?(): boolean
}

const runtimeTargets = new Map<string, RuntimeTarget>()

export function registerRuntimeTarget(target: RuntimeTarget): void {
  if (runtimeTargets.has(target.name)) {
    throw new Error(`runtime target already registered: ${target.name}`)
  }
  runtimeTargets.set(target.name, target)
}

export function unregisterRuntimeTarget(name: string, target?: RuntimeTarget): void {
  if (target && runtimeTargets.get(name) !== target) return
  runtimeTargets.delete(name)
}

export function runtimeTargetOf(name: string): RuntimeTarget | undefined {
  return runtimeTargets.get(name)
}

export function runtimeTargetEntries(): Array<[string, RuntimeTarget]> {
  return Array.from(runtimeTargets.entries())
}

export function targetCount(name: string): number {
  return sessionsOf(name).length + (runtimeTargets.has(name) ? 1 : 0)
}

export function targetNames(): string[] {
  return Array.from(new Set([...byName.keys(), ...runtimeTargets.keys()]))
}

export function totalTargetCount(): number {
  return allSessions().length + runtimeTargets.size
}

export function onlineTargetListStr(): string {
  const items = targetNames()
    .map(name => ({ name, number: channelNumberOf(name) }))
    .sort((left, right) => left.number - right.number)
    .map(({ name, number }) => `${name}(#${number})`)
  return items.length ? items.join(', ') : '(no active channel)'
}

export function clearRuntimeTargetsForTest(): void {
  runtimeTargets.clear()
}
