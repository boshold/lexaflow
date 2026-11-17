import assert from 'node:assert/strict'
import { join } from 'node:path'
import { consumerEnvironment, runProcess } from '../helpers/process.ts'
import { currentNuxtConsumer, nuxtWorkspace } from '../helpers/nuxt.ts'

await currentNuxtConsumer()
const result = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/nuxt'), ['build'], { cwd: nuxtWorkspace, env: await consumerEnvironment(nuxtWorkspace), timeoutMs: 240_000, maxOutputBytes: 8_000_000 })
console.log(result.stdout)
console.error(result.stderr)
assert.equal(result.code, 0)
