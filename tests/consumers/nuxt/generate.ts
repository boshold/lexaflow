import assert from 'node:assert/strict'
import { join } from 'node:path'
import { consumerEnvironment, runProcess } from '../helpers/process.ts'
import { currentNuxtConsumer, nuxtWorkspace } from '../helpers/nuxt.ts'

await currentNuxtConsumer()
const env = await consumerEnvironment(nuxtWorkspace)
for (const args of [['--locales', 'en,pl'], ['--locales', 'en-GB', '--keys', 'region.message']]) {
  const result = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/lexaflow'), ['translate', '--mode', 'missing', ...args, '--json', '--non-interactive'], { cwd: nuxtWorkspace, env })
  console.log(result.stdout)
  console.error(result.stderr)
  assert.equal(result.code, 0)
}
