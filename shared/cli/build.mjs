import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const target = resolve(process.argv[2] || join(here, 'dist', 'ka.mjs'))
const { outputFiles } = await build({
  absWorkingDir: here, entryPoints: { ka: 'index.ts', 'legacy-inject': 'legacy-inject.ts', 'routing': 'routing.ts' },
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
  const staged = join(dir, 'ka.mjs')
  execFileSync(process.execPath, [staged, 'workshop', 'attach', '--help'], { cwd: dir, stdio: 'pipe' })
  renameSync(join(dir, 'legacy-inject.mjs'), join(dirname(target), 'legacy-inject.mjs'))
  renameSync(join(dir, 'routing.mjs'), join(dirname(target), 'routing.mjs'))
  renameSync(staged, target)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
