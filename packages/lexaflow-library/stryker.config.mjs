import { availableParallelism } from 'node:os'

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
  mutate: [
    'src/core/checks/**/*.ts',
    'src/core/message-gate.ts',
    'src/core/qa.ts',
    'src/core/alphabet.ts',
    'src/core/term-patterns.ts',
    'src/core/locale-list.ts',
    'src/core/pending-groups.ts',
    'src/lock/coordinator.ts',
    'src/lock/transaction.ts',
    'src/lock/recovery.ts',
    'src/lock/review-policy.ts',
    'src/adapters/ai/cost-model.ts',
    'src/adapters/ai/plan.ts',
    'src/adapters/ai/prompt.ts',
    'src/adapters/ai/calibration.ts',
    'src/adapters/ai/verify.ts',
    'src/config/defaults.ts',
    'src/config/schema.ts',
  ],
  dryRunTimeoutMinutes: 15,
  timeoutMS: 10_000,
  timeoutFactor: 2,
  concurrency: Math.max(1, availableParallelism() - 2),
  reporters: ['html', 'json', 'clear-text', 'progress'],
  htmlReporter: { fileName: 'reports/mutation/index.html' },
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  clearTextReporter: { reportTests: false, reportMutants: false, reportScoreTable: true },
  incremental: true,
  incrementalFile: 'reports/mutation/stryker-incremental.json',
  // Some unit tests read ../../tests/compat fixtures, so the sandbox must sit two levels below the repo root
  tempDirName: '../../.stryker-tmp',
  // TypeScript 7 has no JS API; a missing file skips Stryker's tsconfig rewrite
  tsconfigFile: 'tsconfig.stryker-skip.json',
  thresholds: { high: 90, low: 80, break: 90 },
}
