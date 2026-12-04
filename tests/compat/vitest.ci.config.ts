import { configDefaults, defineConfig, mergeConfig } from 'vitest/config'
import base from './vitest.config.ts'

// The installed correctness suite requires packed consumer fixtures.
const SETUP_DEPENDENT_TESTS = [
  'tests/compat/correctness.test.ts',
]

// Offline subset for `pnpm test:ci`: runs on a clean checkout.
export default mergeConfig(base, defineConfig({
  test: {
    exclude: [...configDefaults.exclude, ...SETUP_DEPENDENT_TESTS],
    globalSetup: ['tests/compat/global-setup.ts'],
  },
}))
