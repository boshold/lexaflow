import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/cli/index.ts', 'bin/lexaflow.ts'],
  format: ['esm'],
  dts: true,
  hash: false,
  fixedExtension: false,
})
