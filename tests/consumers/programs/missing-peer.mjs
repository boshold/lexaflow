import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const [format, provider] = process.argv.slice(2)
assert.ok(format === 'esm' || format === 'cjs', 'Expected esm or cjs')
assert.ok(provider === 'claude-code' || provider === 'codex', 'Expected a subscription provider')
const require = createRequire(import.meta.url)
const entry = format === 'esm' ? fileURLToPath(import.meta.resolve('@bosdev/lexaflow-library')) : require.resolve('@bosdev/lexaflow-library')
const libraryRequire = createRequire(entry)
const absentPeers = ['@anthropic-ai/claude-agent-sdk', '@openai/codex-sdk']
for (const peer of absentPeers) {
  assert.throws(() => libraryRequire.resolve(peer), error => error instanceof Error
    && 'code' in error && (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND'),
  `${peer} must be absent from the installed library context`)
}
const library = format === 'esm' ? await import('@bosdev/lexaflow-library') : require('@bosdev/lexaflow-library')
library.setLogLevel(-999)
await writeFile('source.en.json', JSON.stringify({ greeting: 'Welcome back' }))
const engine = library.createEngine({
  sourceLocale: 'en', sourceFiles: ['source.en.json'], targetLocales: ['de'],
  outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'ai', ai: { provider, review: false },
}, { cwd: process.cwd() })
assert.equal((await engine.validate()).isValid, true)
const check = await engine.translate({ mode: 'missing', check: true })
assert.equal(check.pending, 1)
assert.equal(check.translated, 0)
await assert.rejects(readFile('.lexaflow-lock.json'), { code: 'ENOENT' })
await assert.rejects(stat('out'), { code: 'ENOENT' })
let code
try {
  const result = await engine.translate({ mode: 'missing', deadlineAt: Date.now() + 10_000, shutdownTimeoutMs: 500 })
  assert.equal(result.translated, 0)
  const diagnostic = result.diagnostics.some(item => item.code === 'AI_SDK_MISSING' || item.message.includes('AI_SDK_MISSING'))
  const explicitError = result.errors.some(error => error.error.includes('AI_SDK_MISSING'))
  if (diagnostic || explicitError) code = 'AI_SDK_MISSING'
} catch (error) {
  if (error instanceof Error && error.message.includes('AI_SDK_MISSING')) code = 'AI_SDK_MISSING'
  else throw error
}
assert.equal(code, 'AI_SDK_MISSING', 'Selected absent SDK must have an explicit missing-peer failure')
await assert.rejects(readFile('out/de.json'), { code: 'ENOENT' })
console.log(JSON.stringify({ format, provider, code, missingPeer: true, absentPeers }))
