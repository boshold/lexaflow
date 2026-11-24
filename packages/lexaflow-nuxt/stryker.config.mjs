import library from '../lexaflow-library/stryker.config.mjs'

export default {
  ...library,
  mutate: ['src/module.ts'],
  ignoreStatic: false,
  incremental: false,
  ignorePatterns: [...library.ignorePatterns, 'tsconfig*.json'],
  vitest: { configFile: 'vitest.config.ts', related: false },
}
