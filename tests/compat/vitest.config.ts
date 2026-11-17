import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/compat/**/*.test.ts'], exclude: ['tests/compat/workspaces/**', 'tests/compat/.work/**', 'tests/compat/artifacts/**', 'tests/compat/**/*.live.test.ts', 'tests/compat/live/**'],
    setupFiles: ['tests/setup/offline.mjs'], passWithNoTests: false,
    fileParallelism: false, maxWorkers: 1, testTimeout: 90_000, hookTimeout: 120_000,
  },
})
