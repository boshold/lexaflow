import { configDefaults, defineConfig, mergeConfig } from 'vitest/config'
import base from './vitest.config.ts'

// These need generated or untracked directories: tests/consumers/.work, compat workspace node_modules, the local fixture reference.
const SETUP_DEPENDENT_TESTS = [
  'tests/compat/correctness.test.ts',
  'tests/compat/live-product-integration.test.ts',
  'tests/compat/legacy-live-entrypoints.test.ts',
]

// Offline subset for `pnpm test:ci`: runs on a clean checkout.
export default mergeConfig(base, defineConfig({
  test: {
    exclude: [...configDefaults.exclude, ...SETUP_DEPENDENT_TESTS],
    globalSetup: ['tests/compat/global-setup.ts'],
  },
}))
