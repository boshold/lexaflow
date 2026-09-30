import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'tests/live/**'],
    passWithNoTests: true,
    // The first import of the o200k_base encoding takes several seconds on a 2 vCPU CI runner
    testTimeout: 30_000,
  },
})
