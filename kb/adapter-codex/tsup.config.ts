import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/hooks/capture-hook.ts', 'src/rollout-reader-cli.ts'],
  format: ['esm'],
  // install.sh deploys the reader by itself, not the hook's output tree.
  splitting: false,
  target: 'node20',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
})
