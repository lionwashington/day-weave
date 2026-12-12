// Print a native session ID only for the host owned by this tmux pane.
// Ordinary launch: node execs in place. Inbox launch: bwrap supervises
// the host; never accept a sibling, a native peer or a PID from a stale socket.
import {readFileSync} from 'node:fs'
import {join, resolve} from 'node:path'

const [leader, channel, mate, runtime] = process.argv.slice(2)
function owns(pid) {
  const pane = Number(leader)
  if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(pane) || pane <= 1) return false
  if (pid === pane) return true
  if (process.platform !== 'linux' || !mate || !runtime) return false
  for (let depth = 0; depth <= 2; depth++) {
    const read = file => readFileSync('/proc/' + pid + '/' + file, 'utf8')
    const status = read('status')
    if (Number(status.match(/^Uid:\s+\d+\s+(\d+)/m)?.[1]) !== process.getuid()) return false
    const args = read('cmdline').split('\0')
    if (!depth) {
      if (resolve(args[1]) !== join(runtime, 'host.mjs') || args[2] !== mate) return false
    } else {
      const i = args.indexOf('--')
      if (read('comm').trim() !== 'bwrap' || i < 0 ||
          args[i+1] !== join(runtime,'bin/start-pane.sh') || args[i+2] !== mate) return false
      if (pid === pane) return true
    }
    pid = Number(status.match(/^PPid:\s+(\d+)/m)?.[1])
    if (!(pid > 1)) return false
  }
  return false
}

try {
  const s = JSON.parse(readFileSync(0, 'utf8'))
  if (s.alive && s.name === channel && typeof s.id === 'string' && s.id && owns(s.pid)) {
    process.stdout.write(s.id)
  }
} catch { /* host not ready, or exited while checking */ }
