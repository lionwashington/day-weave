import { readFileSync, existsSync } from 'fs'
import { parse as parseYaml } from 'yaml'
import { join, dirname } from 'path'
import { homedir } from 'os'
import { z } from 'zod'
import { kbLayout } from './kb-layout.js'

const mateNames = z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/))
const ConfigSchema = z.object({
  // Active channel daemon (telegram | lark). Single source of truth — every ka
  // command derives the daemon type from here (default telegram). The port
  // lives in config.yaml channels.<kind>.port (read by the daemon directly).
  channel_kind: z.enum(['telegram', 'lark']).default('telegram'),
  workspace_path: z.string().optional(),
  state_dir: z.string().default('~/.knowledge-assistant/state'),
  kb: z.object({
    path: z.string().min(1).default('~/knowledge-base'),
    capture: z.object({ mates: mateNames }).catch({ mates: [] }),
    distill: z.object({
      // Scheduling belongs to the kb-distill job. Zod strips the legacy interval key.
      runtime: z.enum(['cc', 'codex']).default('cc'),
      source: z.enum(['auto', 'turns', 'legacy']).optional(),
      max_turns: z.number().int().min(1).max(256).optional(),
      batch_size: z.number().int().min(1).max(64).optional(),
      batch_bytes: z.number().int().min(4096).max(196608).optional(),
      parallelism: z.number().int().min(1).max(3).optional(),
      stale_hours: z.number().int().min(1).max(8760).optional(),
    }).default({}),
    retrieval: z.object({
      max_results: z.number().default(5),
      // Two user-visible search modes:
      // - fts5: SQLite FTS5 lexical search; low-memory default, no embedding model
      // - embedding: existing LanceDB vector + lexical hybrid, available on demand
      mode: z.enum(['embedding', 'fts5']).default('fts5'),
      // Shared HTTP retrieval daemon (kb-retrieval): one resident process holds the
      // LanceDB connection + embedding model (loaded once) and serves every CC over
      // /mcp, instead of each CC spawning its own stdio server. Loopback-only by
      // default. The backend is LanceDB hybrid (vector + Intl-FTS + RRF, top-k) —
      // the single retrieval engine; there is no min_score cutoff (rank-based fusion).
      daemon: z.object({
        host: z.string().default('127.0.0.1'),
        port: z.number().int().min(1).max(65535).default(7705),
      }).default({}),
    }).default({}),
  }),
  memory: z.object({
    frozen_snapshot: z.boolean().default(false),
  }).default({}),
  legacyCaptureAllowed: z.boolean(),
  // Legacy config reader for existing installations. Not used for job routing.
  channels: z.object({
    capture: mateNames.catch([]).optional(),
    inject: z.array(z.string()).default([]).catch([]),
  }).default({}).catch({ capture: [], inject: [] }),
}).transform(config => {
  const legacy = config.channels.capture
  const { legacyCaptureAllowed, ...rest } = config
  const mates = [...new Set(legacyCaptureAllowed ? legacy : config.kb.capture.mates)]
  const capture_key = !legacyCaptureAllowed ? 'kb.capture.mates' :
    legacy !== undefined ? 'channels.capture' : 'unset'
  const capture_compat = legacyCaptureAllowed || legacy === undefined ? 'none' :
    new Set(legacy).size === mates.length && mates.every(m => legacy.includes(m)) ? 'duplicate' : 'conflict'
  // Preserve the old accessor for callers upgrading in stages, never union lists.
  const path = expandHome(config.kb.path).replace(/\/+$/, '')
  if (!path) throw new Error('Invalid kb.path')
  const kb = { ...config.kb, path, capture: { mates } }
  return { ...rest, capture_key, capture_compat, kb, channels: { ...config.channels, capture: mates },
    knowledge_base_path: path, distiller: kb.distill, retrieval: kb.retrieval }
})

const SecretsSchema = z.object({
  amap_api_key: z.string().optional(),
  coros: z.object({
    api_url: z.string().default('https://teamcnapi.coros.com'),
    email: z.string().optional(),
    password: z.string().optional(),
  }).default({}),
}).default({})

export type KaConfig = z.infer<typeof ConfigSchema>
export type KaSecrets = z.infer<typeof SecretsSchema>

function expandHome(filepath: string): string {
  if (filepath.startsWith('~/') || filepath === '~') {
    return join(homedir(), filepath.slice(1))
  }
  return filepath
}

// gen3: config + secrets live in the CONFIG DIR ($KA_CONFIG_DIR, else $KA_HOME/config,
// else ~/.knowledge-assistant/config) — NOT the KA_HOME root. Resolved at call time so
// the daemon / tests can repoint via $KA_CONFIG_DIR or $KA_HOME. (The old top-level
// ~/.knowledge-assistant/config.yaml is retired — everything reads config/ now.)
function configDir(): string {
  if (process.env.KA_CONFIG_DIR) return process.env.KA_CONFIG_DIR
  const home = process.env.KA_HOME || join(homedir(), '.knowledge-assistant')
  return join(home, 'config')
}
function defaultConfigPaths(): string[] {
  const d = configDir()
  return [join(d, 'config.yaml'), join(d, 'config.yml')]
}
function defaultSecretsPaths(): string[] {
  const d = configDir()
  return [join(d, 'secrets.yaml'), join(d, 'secrets.yml')]
}

export function loadConfig(configPath?: string): KaConfig {
  let raw: Record<string, unknown> = {}

  if (configPath) {
    const resolved = expandHome(configPath)
    if (existsSync(resolved)) {
      const content = readFileSync(resolved, 'utf-8')
      try {
        raw = parseYaml(content) ?? {}
      } catch (err) {
        throw new Error(`Failed to parse config at ${resolved}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  } else {
    for (const p of defaultConfigPaths()) {
      const resolved = expandHome(p)
      if (existsSync(resolved)) {
        const content = readFileSync(resolved, 'utf-8')
        try {
          raw = parseYaml(content) ?? {}
        } catch (err) {
          throw new Error(`Failed to parse config at ${resolved}: ${err instanceof Error ? err.message : String(err)}`)
        }
        break
      }
    }
  }

  return normalizeConfig(raw)
}

export function normalizeConfig(raw: Record<string, unknown>): KaConfig {
  // Determine legacy consent before inserting a normalized KB section.
  const config = ConfigSchema.parse({ ...raw, kb: kbLayout(raw), legacyCaptureAllowed: !Object.hasOwn(raw, 'kb') })
  config.state_dir = expandHome(config.state_dir).replace(/\/+$/, '')
  // workspace_path defaults to parent of kb.path
  if (config.workspace_path) {
    config.workspace_path = expandHome(config.workspace_path)
  } else {
    config.workspace_path = dirname(config.kb.path)
  }
  return config
}

/**
 * Decide whether conversations on a given channel should be captured.
 *
 * `channel` is process.env.KA_CHANNEL — the per-pane channel name set by
 * `ka workshop` (main pane = "main"; each mate = its sanitized name; a CC
 * started outside the workshop has none → treated as "").
 *
 * FAIL-CLOSED semantics (better to do nothing than the wrong thing):
 *   - kb.capture.mates non-empty → capture only the listed mates
 *   - empty / missing / malformed → capture NOTHING (false)
 *
 * Never throws — the caller runs inside the Stop hook, where any thrown error
 * would surface in the live CC session.
 */
export function isCaptureChannelAllowed(
  channel: string | undefined,
  config: Pick<KaConfig, 'channels'> & Partial<Pick<KaConfig, 'kb'>>,
): boolean {
  try {
    const wl = config?.kb === undefined ? config?.channels?.capture : config?.kb?.capture?.mates
    if (!Array.isArray(wl) || wl.length === 0) return false
    return wl.includes(channel ?? '')
  } catch {
    return false
  }
}

/**
 * Deprecated config-cli compatibility for older installations.
 * FAIL-CLOSED: missing / empty / malformed → [] (inject nowhere). Never throws.
 * Each returned name is resolved to a tmux pane via @ka_channel by the caller.
 */
export function injectChannels(config: Pick<KaConfig, 'channels'>): string[] {
  try {
    const arr = config?.channels?.inject
    if (!Array.isArray(arr)) return []
    return arr.filter((c): c is string => typeof c === 'string' && c.length > 0)
  } catch {
    return []
  }
}

export function loadSecrets(secretsPath?: string): KaSecrets {
  let raw: Record<string, unknown> = {}

  if (secretsPath) {
    const resolved = expandHome(secretsPath)
    if (existsSync(resolved)) {
      const content = readFileSync(resolved, 'utf-8')
      try {
        raw = parseYaml(content) ?? {}
      } catch (err) {
        throw new Error(`Failed to parse secrets at ${resolved}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  } else {
    for (const p of defaultSecretsPaths()) {
      const resolved = expandHome(p)
      if (existsSync(resolved)) {
        const content = readFileSync(resolved, 'utf-8')
        try {
          raw = parseYaml(content) ?? {}
        } catch (err) {
          throw new Error(`Failed to parse secrets at ${resolved}: ${err instanceof Error ? err.message : String(err)}`)
        }
        break
      }
    }
  }

  return SecretsSchema.parse(raw)
}
