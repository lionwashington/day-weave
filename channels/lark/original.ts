import { execFile } from 'node:child_process'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { FileReceipt, Original } from '../core/src/outbound.ts'

// lark-cli accepts cwd-relative uploads. Never put the file contents in argv
// or make the name part of a shell expression. Do not retry uncertain creates.
export async function larkOriginal(bin: string, target: string, file: Original): Promise<FileReceipt> {
  if (!/^oc_[\w-]+$/.test(target) || basename(file.name) !== file.name ||
      !file.name || file.name.startsWith('.')) return 'rejected'
  const dir = await mkdtemp(join(tmpdir(), 'ka-lark-send-'))
  const path = join(dir, file.name)
  try {
    await writeFile(path, file.bytes, {mode: 0o600, flag: 'wx'})
    // Login profiles can change cwd. Re-enter the exact private directory
    // after shell setup or fail closed instead of sending a same-named file.
    const command = [
      'if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh" --no-use; fi',
      'builtin cd -P -- "$1" || exit 1',
      'shift',
      'unset BASH_ENV',
      'exec "$@"',
    ].join('\n')
    return await new Promise<FileReceipt>(resolve => {
      const child = execFile('bash', ['-lc', command, 'ka-lark', dir, bin, 'im', '+messages-send', '--as', 'bot',
        '--chat-id', target, '--file', './' + file.name], {
        cwd: dir, timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024
      }, (error, stdout) => {
        try {
          const parsed = JSON.parse(stdout)
          const data = parsed.data ?? parsed
          const ok = !error && parsed.ok !== false && !parsed.error && (parsed.code ?? 0) === 0 &&
            typeof data.message_id === 'string' && /^om_[\w-]+$/.test(data.message_id) && data.chat_id === target
          resolve(ok ? 'accepted' : 'unknown')
        } catch { resolve('unknown') }
      })
      child.stdin?.end()
    })
  } finally {
    await unlink(path).catch(() => {})
    await rmdir(dir).catch(() => {})
  }
}
