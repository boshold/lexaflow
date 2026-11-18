import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const [engineFormat, adapterFormat, provider] = process.argv.slice(2)
assert.ok(engineFormat === 'esm' || engineFormat === 'cjs')
assert.ok(adapterFormat === 'esm' || adapterFormat === 'cjs')
assert.ok(provider === 'claude-code' || provider === 'codex')
const require = createRequire(import.meta.url)
const esm = await import('@bosdev/lexaflow-library')
const cjs = require('@bosdev/lexaflow-library')
esm.setLogLevel(-999)
cjs.setLogLevel(-999)
const engineLibrary = engineFormat === 'esm' ? esm : cjs
const adapterLibrary = adapterFormat === 'esm' ? esm : cjs
const absentPeers = ['@anthropic-ai/claude-agent-sdk', '@openai/codex-sdk']
for (const entry of [fileURLToPath(import.meta.resolve('@bosdev/lexaflow-library')), require.resolve('@bosdev/lexaflow-library')]) {
  for (const peer of absentPeers) assert.throws(() => createRequire(entry).resolve(peer), error => error instanceof Error
    && 'code' in error && (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND'))
}
await writeFile('source.json', JSON.stringify({ greeting: 'Welcome back' }))
const config = adapterLibrary.LexaflowConfigSchema.parse({
  sourceLocale: 'en', sourceFiles: ['source.json'], targetLocales: ['de'],
  outputDir: 'out', outputFormat: 'vue-i18n', lockFile: 'state.lock',
  adapter: 'ai', ai: { provider, review: false },
})
const adapter = adapterLibrary.resolveAdapter('ai', config)
const engine = engineLibrary.createEngine({ ...config, adapter }, { cwd: process.cwd() })
assert.equal((await engine.validate()).isValid, true)
assert.equal((await engine.translate({ mode: 'missing', check: true })).pending, 1)
await assert.rejects(readFile('state.lock'), { code: 'ENOENT' })
await assert.rejects(stat('out'), { code: 'ENOENT' })
const translated = await engine.translate({ mode: 'missing', deadlineAt: Date.now() + 10_000 })
assert.equal(translated.translated, 0)
assert.equal(translated.pending, 1)
assert.equal(translated.failed, 1)
assert.equal(translated.usage.total.requests, 0)
assert.ok(translated.diagnostics.some(item => item.code === 'AI_SDK_MISSING'), 'Mixed-format translation must retain the explicit setup code')
assert.ok(translated.errors.every(item => item.error === 'AI_SDK_MISSING: Install the optional SDK for the selected subscription provider.'))
await assert.rejects(readFile('out/de.json'), { code: 'ENOENT' })

const seed = engineLibrary.createEngine({ ...config, adapter: {
  name: 'mixed-review-seed', validateConfig() {}, async checkStatus() { return { available: true } },
  async translateBatch(request) { return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) } },
} }, { cwd: process.cwd() })
assert.equal((await seed.translate({ mode: 'missing' })).translated, 1)
const outputBefore = await readFile('out/de.json', 'utf8')
const lockBefore = await readFile('state.lock', 'utf8')
const reviewed = await engine.review({ locales: ['de'], checks: ['unchanged'], deadlineAt: Date.now() + 10_000 })
assert.ok(reviewed.diagnostics.some(item => item.code === 'AI_SDK_MISSING'), 'Mixed-format review must retain the explicit setup code')
assert.equal(reviewed.usage.total.requests, 0)
assert.equal(reviewed.locales[0].reviewed, 1)
assert.equal(reviewed.locales[0].failed, 1)
assert.equal(await readFile('out/de.json', 'utf8'), outputBefore)
assert.equal(await readFile('state.lock', 'utf8'), lockBefore)
console.log(JSON.stringify({ engineFormat, adapterFormat, provider, translateCode: 'AI_SDK_MISSING', reviewCode: 'AI_SDK_MISSING', requests: translated.usage.total.requests, reviewRequests: reviewed.usage.total.requests, missingPeer: true }))
