import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const target = resolve(process.argv[2] || join(here, 'dist', 'ka.mjs'))
const { outputFiles } = await build({
  absWorkingDir: here, entryPoints: { ka: 'index.ts', 'legacy-inject': 'legacy-inject.ts', 'routing': 'routing.ts',
    'local-ws': 'local-ws.mjs', 'local-mcp': 'local-mcp.mjs' },
  outdir: 'dist', outExtension: { '.js': '.mjs' }, write: false, bundle: true,
  platform: 'node', target: 'node22', format: 'esm', legalComments: 'inline',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
})
mkdirSync(dirname(target), { recursive: true })
const dir = mkdtempSync(join(dirname(target), '.build-'))
try {
  for (const output of outputFiles) {
    const file = join(dir, basename(output.path))
    writeFileSync(file, output.contents)
    execFileSync(process.execPath, ['--check', file])
  }
  // Bind the protocol to the actual readers from this checkout. A partial
  // deployment may have the new CLI but still launch unauthenticated clients.
  const files = {}
  const readers = [
    'shared/ops/common.sh', 'shared/ops/local_http.py', 'shared/ops/local-client.mjs',
    'shared/ops/local-auth.mjs', 'shared/ops/service_runtime.py', 'shared/ops/service_host.py',
    'shared/ops/native-services.py', 'shared/ops/auth.py', 'shared/ops/auth_audit.py',
    'shared/ops/component-release.py', 'shared/ops/service_agent_host.py',
    'channels/ops/daemon.sh', 'channels/ops/reply-safety-hook.py', 'cron/ops/cron-run.sh',
    'kb/ops/kb-reindex.sh', 'workshop/ops/default-recovery.py', 'workshop/ops/workshop-actions.sh',
    ...['codex/bin/start-pane.sh','cc/bin/start-pane.sh','codex/new-session.mjs','codex/probe-ready.mjs',
      'codex/select-thread.mjs','codex/stop-runtime.py','antigravity/tool-gateway.mjs','antigravity/host.mjs',
      'antigravity/launch.sh','antigravity/local-cron.mjs','switch-runtime.mjs','update-host.mjs'
    ].map(f => 'workshop/ops/runtimes/' + f),
  ]
  const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
  for (const file of readers) files[file] = sha(join(here, '../..', file))
  for (const file of ['local-ws.mjs','local-mcp.mjs','routing.mjs','ka.mjs'])
    files['shared/cli/dist/'+file] = sha(join(dir,file))
  // Component releases install independently of the CLI. Pin the shell
  // readers in each active release, not just the common management scripts.
  const components = {}
  for (const kind of ['telegram','lark','whatsapp','kb']) {
    const source = kind === 'kb' ? 'kb/ops/kb-retrieval' : 'channels/'+kind
    const scripts = ['daemon.sh','start.sh','stop.sh','status.sh']
    if (kind === 'kb') scripts.push('daemon-process.sh')
    components[kind] = Object.fromEntries(scripts.map(name =>
      [name, sha(join(here,'../..',source,name))]))
  }
  writeFileSync(join(dir,'local-contract.json'), JSON.stringify({protocol:'ka-local-v1',files,components}))
  const staged = join(dir, 'ka.mjs')
  execFileSync(process.execPath, [staged, 'workshop', 'attach', '--help'], { cwd: dir, stdio: 'pipe' })
  renameSync(join(dir, 'legacy-inject.mjs'), join(dirname(target), 'legacy-inject.mjs'))
  renameSync(join(dir, 'routing.mjs'), join(dirname(target), 'routing.mjs'))
  for (const file of ['local-ws.mjs','local-mcp.mjs','local-contract.json'])
    renameSync(join(dir,file), join(dirname(target),file))
  renameSync(staged, target)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
