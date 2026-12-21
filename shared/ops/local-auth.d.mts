import type { Server } from 'node:http'
export function installGate(app: unknown, role: 'kb'|'channel'): string|null
export function listen(app: unknown, path: string|null, port: number, host: string,
  ready: () => Promise<void>, fail: (e: Error) => void): Server
export function configured(): boolean
export function localFetch(role: string, url: string|URL, init?: RequestInit): Promise<Response>
