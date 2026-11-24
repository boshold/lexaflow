import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'

// Stryker copies this package into a nested sandbox, so locate the repo-level guard by walking up
function findOfflineGuard(directory: string): string {
  const candidate = join(directory, 'tests/setup/offline.mjs')
  if (existsSync(candidate)) return candidate
  const parent = dirname(directory)
  if (parent === directory) throw new Error('tests/setup/offline.mjs not found')
  return findOfflineGuard(parent)
}

export default defineConfig({
  test: {
    include: [
      'tests/unit/**/*.test.ts',
      // The lock core is tested on the file system here; the unit suite barely reaches it
      ...['lock-coordinator', 'group-transaction', 'transaction-recovery', 'recovery-scope', 'coherent-read', 'guard-liveness',
        'grouped-pipeline', 'grouped-pipeline-inline-review', 'grouped-pipeline-budget', 'grouped-provider-setup',
        'grouped-adopt', 'grouped-public-engine', 'ai-usage-accounting',
        'ai-adapter-engine', 'adopt-origin-machine', 'batch-retry', 'count-message-hints', 'execution-control', 'hand-written-origin',
        'grouped-pipeline-batch-resume', 'grouped-pipeline-batch', 'leftover-fixture', 'grouped-review', 'term-notes', 'fused-links',
        'output-path-pattern', 'leaf-to-namespace', 'estimate-calibration-fixture', 'count-label-upgrade', 'pending-groups',
        'group-lock-merge', 'source-import', 'plural-edge-whitespace', 'reset-lock-scope', 'write-failure-isolation', 'plural-profile-runtime']
        .map(name => `tests/integration/${name}.test.ts`),
    ],
    exclude: [...configDefaults.exclude, 'tests/live/**', 'tests/unit/core/encoding-sweep.test.ts'],
    // Stryker IPC uses loopback sockets, so the offline guard loads per worker instead of via NODE_OPTIONS
    setupFiles: [findOfflineGuard(dirname(fileURLToPath(import.meta.url)))],
    passWithNoTests: true,
    testTimeout: 30_000,
  },
})
