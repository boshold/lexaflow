import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const format = process.argv[2]
assert.ok(format === 'esm' || format === 'cjs', 'Expected esm or cjs')
const require = createRequire(import.meta.url)
const library = format === 'esm' ? await import('@bosdev/lexaflow-library') : require('@bosdev/lexaflow-library')
const pluralLibrary = format === 'esm'
  ? await import('@bosdev/lexaflow-library/plural-rules')
  : require('@bosdev/lexaflow-library/plural-rules')
const optionValues = format === 'esm'
  ? await import('@bosdev/lexaflow-library/option-values')
  : require('@bosdev/lexaflow-library/option-values')
assert.deepEqual(optionValues.AI_PROVIDER_NAMES, library.AI_PROVIDER_NAMES)
assert.deepEqual(optionValues.REVIEW_CHECKS, library.REVIEW_CHECKS)
library.setLogLevel(-999)

const estimateAdapter = library.resolveAdapter('ai', library.LexaflowConfigSchema.parse({
  sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.en.json'], outputFormat: 'vue-i18n',
  ai: { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'offline-test-key', review: false },
}))
const estimate = value => estimateAdapter.estimate({
  sourceLocale: 'en', targetLocale: 'de', texts: [{ id: 'estimate', key: 'estimate', value }],
})
const [compactEstimate, spacedEstimate] = await Promise.all([
  estimate('a'.repeat(192)), estimate('a '.repeat(96)),
])
assert.equal(compactEstimate.requests, 1)
assert.equal(spacedEstimate.requests, 1)
for (const key of ['inputTokens', 'outputTokens']) {
  assert.equal(typeof compactEstimate[key], 'number')
  assert.equal(typeof spacedEstimate[key], 'number')
  assert.ok(spacedEstimate[key] > compactEstimate[key])
}

const source = { greeting: 'Welcome back', menu: ['Open settings', 'Close settings'] }
const expected = { greeting: 'Willkommen zurück', menu: ['Einstellungen öffnen', 'Einstellungen schließen'] }
const translations = new Map([
  ['Welcome back', expected.greeting],
  ['Open settings', expected.menu[0]],
  ['Close settings', expected.menu[1]],
])
await writeFile('source.en.json', JSON.stringify(source))
let calls = 0
const adapter = {
  name: 'installed-consumer-fake',
  capabilities: { usage: true },
  validateConfig() {},
  async checkStatus() { return { available: true } },
  async translateBatch(request) {
    calls += 1
    assert.equal(request.sourceLocale, 'en')
    assert.equal(request.targetLocale, 'de')
    assert.equal(new Set(request.texts.map(text => text.id)).size, request.texts.length)
    return {
      translations: request.texts.map(text => {
        const translatedValue = translations.get(text.value)
        assert.equal(typeof translatedValue, 'string', 'Unknown synthetic source value')
        return { id: text.id, translatedValue }
      }),
      usage: { requests: 1, inputTokens: 7, outputTokens: 3, costUsd: 0, paidEquivalentUsd: null, model: 'installed-fake', billing: 'free' },
    }
  },
}
const engine = library.createEngine({
  sourceLocale: 'en', sourceFiles: ['source.en.json'], targetLocales: ['de'],
  outputDir: 'out', outputFormat: 'vue-i18n', adapter,
}, { cwd: process.cwd() })
assert.equal((await engine.validate()).isValid, true)
const initial = await engine.translate({ mode: 'missing', check: true })
assert.equal(initial.pending, 3)
assert.equal(initial.translated, 0)
assert.equal(calls, 0)
const result = await engine.translate({ mode: 'missing' })
assert.equal(result.translated, 3)
assert.equal(result.pending, 0)
assert.equal(result.failed, 0)
assert.equal(result.usage?.total.requests, 1)
assert.equal(result.usage?.total.inputTokens, 7)
const output = JSON.parse(await readFile('out/de.json', 'utf8'))
assert.deepEqual(output, expected)
assert.deepEqual(JSON.parse(await readFile('out/en.json', 'utf8')), source)
const lockFile = resolve('.lexaflow-lock.json')
const lock = library.parseLock(await readFile(lockFile, 'utf8'), lockFile)
assert.equal(lock.version, 8)
assert.equal(Object.keys(lock.groups).length, 3)
assert.ok(Object.values(lock.groups).every(group => group.targets.de !== undefined))
const status = await engine.status({ locales: ['de'] })
assert.equal(status.totalKeys, 3)
assert.equal(status.locales.length, 1)
assert.equal(status.locales[0]?.translated, 3)
assert.equal(status.locales[0]?.missing, 0)
assert.equal((await engine.qa({ locales: ['de'] })).errors, 0)
const beforeRerun = await readFile(lockFile, 'utf8')
const rerun = await engine.translate({ mode: 'missing' })
assert.equal(rerun.translated, 0)
assert.equal(rerun.pending, 0)
assert.equal(calls, 1)
assert.equal(await readFile(lockFile, 'utf8'), beforeRerun)
const counts = [0, 1, 2, 5, 22, 0.5, 1.5]
const rules = pluralLibrary.pluralRulesFor(['en', 'pl'], undefined, { mode: 'cldr', decimals: 'cldr' })
const plural = {
  en: counts.map(count => rules.en(count, 2)),
  pl: counts.map(count => rules.pl(count, 4)),
}
assert.deepEqual(plural.en, [1, 0, 1, 1, 1, 1, 1])
assert.deepEqual(plural.pl, [2, 0, 1, 2, 1, 3, 3])
console.log(JSON.stringify({ format, translated: result.translated, pending: result.pending, lockVersion: lock.version, output, calls, plural }))
