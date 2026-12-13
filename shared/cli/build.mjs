import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const target = resolve(process.argv[2] || join(here, 'dist', 'ka.mjs'))
const { outputFiles } = await build({
  absWorkingDir: here, entryPoints: ['index.ts'], write: false, bundle: true,
  platform: 'node', target: 'node22', format: 'esm', legalComments: 'inline',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
})
mkdirSync(dirname(target), { recursive: true })
const dir = mkdtempSync(join(dirname(target), '.build-'))
try {
  const staged = join(dir, 'ka.mjs')
  writeFileSync(staged, outputFiles[0].contents)
  execFileSync(process.execPath, ['--check', staged])
  execFileSync(process.execPath, [staged, 'workshop', 'attach', '--help'], { cwd: dir, stdio: 'pipe' })
  renameSync(staged, target)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
