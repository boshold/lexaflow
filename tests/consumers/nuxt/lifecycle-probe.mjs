import assert from 'node:assert/strict'
import { loadNuxt, buildNuxt } from 'nuxt/kit'

const [rootDir, operation] = process.argv.slice(2)
assert.ok(rootDir)
assert.ok(['hook', 'build'].includes(operation))
const cwd = process.cwd()
let nuxt
let outcome
try {
  nuxt = await loadNuxt({ cwd: rootDir, dev: false, ready: true })
  if (operation === 'build') await buildNuxt(nuxt)
  else await nuxt.callHook('build:before')
  outcome = { ok: true }
} catch (error) {
  outcome = { ok: false, code: typeof error?.code === 'string' ? error.code : null, message: error instanceof Error ? error.message : 'Unknown failure' }
} finally {
  await nuxt?.close()
}
assert.equal(process.cwd(), cwd)
console.log(`LIFECYCLE_RESULT=${JSON.stringify({ ...outcome, cwd })}`)
