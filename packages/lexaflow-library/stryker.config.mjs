import { availableParallelism } from 'node:os'
import { mutationShards, mutationThreshold } from './mutation-scope.mjs'

const shard = process.env.LEXAFLOW_MUTATION_SHARD
if (shard && !Object.hasOwn(mutationShards, shard)) throw new Error(`Unknown mutation shard: ${shard}`)

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  // pnpm isolates node_modules, so Stryker's own plugin glob misses the runner
  plugins: [import.meta.resolve('@stryker-mutator/vitest-runner')],
  testRunner: 'vitest',
  vitest: { configFile: 'vitest.mutation.config.ts', related: false },
  coverageAnalysis: 'perTest',
  ignorePatterns: ['coverage/**', 'reports/**'],
  // Module-level constants rerun every test per mutant: 10% of mutants, 70% of the run time
  ignoreStatic: true,
  mutate: shard ? mutationShards[shard] : Object.values(mutationShards).flat(),
  dryRunTimeoutMinutes: 15,
  timeoutMS: 10_000,
  timeoutFactor: 2,
  concurrency: Math.max(1, availableParallelism() - 2),
  reporters: ['html', 'json', 'clear-text', 'progress'],
  htmlReporter: { fileName: 'reports/mutation/index.html' },
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  clearTextReporter: { reportTests: false, reportMutants: false, reportScoreTable: true },
  incremental: !shard && process.env.CI !== 'true',
  incrementalFile: 'reports/mutation/stryker-incremental.json',
  // Some unit tests read ../../tests/compat fixtures, so the sandbox must sit two levels below the repo root
  tempDirName: '../../.stryker-tmp',
  // TypeScript 7 has no JS API; a missing file skips Stryker's tsconfig rewrite
  tsconfigFile: 'tsconfig.stryker-skip.json',
  thresholds: { high: mutationThreshold, low: 80, break: shard ? null : mutationThreshold },
}
