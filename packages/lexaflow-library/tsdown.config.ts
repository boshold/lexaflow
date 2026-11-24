import { defineConfig, type UserConfig } from 'tsdown'

const options = {
  format: ['esm', 'cjs'],
  dts: true,
  hash: false,
  fixedExtension: false,
} satisfies UserConfig

export default defineConfig([
  { ...options, entry: ['src/index.ts', 'src/plural-rules.ts'] },
  { ...options, entry: ['src/option-values.ts'], outDir: 'dist/options' },
])
