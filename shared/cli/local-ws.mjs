import WS from 'ws'
import { basename, dirname, join } from 'node:path'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { check, paths, directory, stat } from '../ops/local-auth.mjs'

export function openPrivate(endpoint) {
  const dir = paths().run
  directory(dir)
  const path = endpoint.slice('unix://'.length)
  check(endpoint.startsWith('unix://') && path === join(dir,path.split('/').at(-1)) &&
    /^c-[0-9a-f-]+\.sock$/.test(path.split('/').at(-1)) && !/[:?#%]/.test(path))
  const uid = process.getuid()
  const link = stat(path)
  check(link?.uid === uid)
  // Codex can publish the requested path as a link to its own private
  // per-UID directory. Connect to the checked target, not the link.
  const dest = link.isSymbolicLink() ? realpathSync(path) : path
  if (dest !== path) {
    const parent = dirname(dest)
    check(['/tmp',tmpdir()].some(t => parent === join(realpathSync(t),'codex-daemon-'+uid)) &&
      /^[0-9a-f]{64}$/.test(basename(dest)))
    directory(parent)
  }
  const socket = stat(dest)
  check(socket?.isSocket() && socket.uid === uid)
  return new WS('ws+unix://'+dest+':/', {handshakeTimeout:5000})
}
