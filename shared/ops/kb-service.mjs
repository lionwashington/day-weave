// A narrow bridge for host tools; no YAML excerpts or paths on either stream.
import { readFileSync } from 'node:fs'
import { kbService } from '../cli/dist/routing.mjs'

try {
  const {port, stamp} = kbService(readFileSync(0, 'utf8'))
  if (process.argv[2] === 'port') console.log(port)
  else if (process.argv[2] === 'stamp') console.log(stamp ?? '')
  else process.exitCode = 2
} catch {
  console.error('Invalid KB settings; check kb.path, kb.distill and kb.retrieval')
  process.exitCode = 1
}
