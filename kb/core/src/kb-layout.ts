import { isDeepStrictEqual } from 'node:util'

// The CLI migration worker also bundles these rules on hosts without KB.
export const kbFields = {
  knowledge_base_path: 'path',
  distiller: 'distill',
  retrieval: 'retrieval',
} as const

export function kbLayout(raw: Record<string, unknown>) {
  const section = raw.kb
  const kb = section && typeof section === 'object' && !Array.isArray(section)
    ? { ...section } as Record<string, unknown> : {}
  for (const [old, key] of Object.entries(kbFields)) {
    if (!Object.hasOwn(raw, old)) continue
    if (Object.hasOwn(kb, key) && !isDeepStrictEqual(kb[key], raw[old])) {
      throw new Error('Conflicting KB settings: ' + old + ' and kb.' + key)
    }
    kb[key] = raw[old]
  }
  return kb
}
