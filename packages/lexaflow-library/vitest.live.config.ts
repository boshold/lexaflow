import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/live/**/*.live.test.ts'],
    testTimeout: 1_800_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
})
