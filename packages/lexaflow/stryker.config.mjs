import library from '../lexaflow-library/stryker.config.mjs'

export default {
  ...library,
  mutate: ['src/cli/command-options.ts', 'src/options.ts', 'src/cli/grouped-commands.ts'],
  ignoreStatic: false,
  incremental: false,
  ignorePatterns: [...library.ignorePatterns, 'tsconfig*.json'],
  vitest: { configFile: 'vitest.mutation.config.ts', related: false },
}
