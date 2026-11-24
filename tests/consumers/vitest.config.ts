import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/consumers/*.test.ts'],
    exclude: ['tests/consumers/.work/**'],
    passWithNoTests: false,
    reporters: ['verbose'],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 90_000,
    hookTimeout: 120_000,
  },
})
