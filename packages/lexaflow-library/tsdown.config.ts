import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/plural-rules.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  hash: false,
  fixedExtension: false,
})
