import { globSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const mutationThreshold = 90

const checks = globSync('src/core/checks/**/*.ts', { cwd: fileURLToPath(new URL('.', import.meta.url)) })
  .map(file => file.replaceAll('\\', '/')).sort()

export const mutationShards = {
  checks: [
    ...checks,
    'src/core/message-gate.ts',
    'src/core/qa.ts',
    'src/core/alphabet.ts',
    'src/core/term-patterns.ts',
    'src/core/locale-list.ts',
  ],
  pipeline: [
    'src/core/pending-groups.ts',
    'src/core/grouped-pipeline.ts',
    'src/core/grouped-recovery.ts',
    'src/core/provider-receipt.ts',
    'src/core/batch-state.ts',
    'src/core/usage.ts',
    'src/config/unknown-keys.ts',
    'src/config/defaults.ts',
    'src/config/schema.ts',
  ],
  lock: [
    'src/lock/coordinator.ts',
    'src/lock/transaction.ts',
    'src/lock/recovery.ts',
    'src/lock/review-policy.ts',
  ],
  ai: [
    'src/adapters/ai/batch-runner.ts',
    'src/adapters/ai/meaning.ts',
    'src/adapters/ai/meaning-reading.ts',
    'src/adapters/ai/cost-model.ts',
    'src/adapters/ai/plan.ts',
    'src/adapters/ai/prompt.ts',
    'src/adapters/ai/calibration.ts',
    'src/adapters/ai/verify.ts',
  ],
}
