// A narrow bridge for host tools; no YAML excerpts or paths on either stream.
import { readFileSync } from 'node:fs'
import { hasRetiredSnapshot, kbService } from '../cli/dist/routing.mjs'

try {
  const text = readFileSync(0, 'utf8')
  switch (process.argv[2]) {
    case 'port': console.log(kbService(text).port); break
    case 'stamp': console.log(kbService(text).stamp ?? ''); break
    case 'retired-snapshot': process.exitCode = hasRetiredSnapshot(text) ? 0 : 1; break
    default: process.exitCode = 2
  }
} catch {
  console.error('Invalid KB settings; check kb.path, kb.distill and kb.retrieval')
  process.exitCode = 1
}
