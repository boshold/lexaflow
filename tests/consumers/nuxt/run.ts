import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanupOwnedBrowsers } from '../helpers/browser.ts'
import { withServiceCleanup } from '../helpers/nuxt-services.ts'
import { redactDiagnostic, repositoryRoot, runProcess, setupEnvironment, workRoot } from '../helpers/process.ts'

await mkdir(workRoot, { recursive: true })
const runtime = await mkdtemp('/tmp/lf-nuxt-')
const controller = new AbortController()
const interrupt = () => controller.abort('SIGINT')
const terminate = () => controller.abort('SIGTERM')
process.once('SIGINT', interrupt)
process.once('SIGTERM', terminate)
await withServiceCleanup(async () => {
  const env = {
    ...setupEnvironment(),
    LEXAFLOW_CONSUMER_RUNTIME: runtime,
    LEXAFLOW_TEST_LOOPBACK_PORTS: '49171,49172,24678',
    NODE_OPTIONS: `--import=${join(repositoryRoot, 'tests/setup/offline.mjs')}`,
  }
  const result = await runProcess(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', 'tests/consumers/vitest.config.ts'], {
    cwd: repositoryRoot, env, timeoutMs: 900_000, maxOutputBytes: 8_000_000, logFile: join(workRoot, 'consumer.log'), signal: controller.signal,
  })
  process.stdout.write(redactDiagnostic(result.stdout))
  process.stderr.write(redactDiagnostic(result.stderr))
  assert.equal(result.code, 0, 'Packed consumer suite failed')
}, [async () => {
  await cleanupOwnedBrowsers(runtime)
  await rm(runtime, { recursive: true })
}], 'Packed consumer suite and cleanup failed').finally(() => {
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', terminate)
})
