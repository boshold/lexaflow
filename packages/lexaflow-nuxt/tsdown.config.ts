import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/module.ts'],
  format: ['esm'],
  dts: true,
  hash: false,
  fixedExtension: false,
  deps: {
    neverBundle: ['@nuxt/schema'],
  },
})
