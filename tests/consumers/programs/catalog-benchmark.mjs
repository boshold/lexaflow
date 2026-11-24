import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createEngine } from '@bosdev/lexaflow-library'

const cwd = await mkdtemp(join(process.cwd(), 'catalog-benchmark-'))
const keyCount = 2000
const targetLocales = ['de', 'fr', 'pl']
const rows = []
let requests = 0
let values = 0
const engine = createEngine({
  sourceLocale: 'en', targetLocales, sourceFiles: ['source.json'], outputFormat: 'vue-i18n', outputDir: 'out',
  adapter: {
    name: 'recording',
    validateConfig() {},
    async checkStatus() { return { available: true } },
    async translateBatch(request) {
      requests++
      values += request.texts.length
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: request.targetLocale + ' ' + text.value })) }
    },
  },
}, { cwd })

async function measure(scenario, expectedValues) {
  const previousCalls = requests
  const previousValues = values
  const start = performance.now()
  const result = await engine.translate()
  const elapsedMs = Math.round(performance.now() - start)
  assert.equal(result.failed, 0)
  assert.equal(result.pending, 0)
  assert.equal(values - previousValues, expectedValues)
  if (!expectedValues) assert.equal(requests, previousCalls)
  rows.push({ scenario, elapsedMs, requests: requests - previousCalls, values: values - previousValues })
}

try {
  const source = Object.fromEntries(Array.from({ length: keyCount }, (_, index) => ['key' + index, 'Menu action ' + index]))
  const save = () => writeFile(join(cwd, 'source.json'), JSON.stringify(source))
  await save()
  await measure('first', keyCount * targetLocales.length)
  await measure('unchanged', 0)
  source.key0 = 'New menu action'
  await save()
  await measure('one-key-change', targetLocales.length)
  const manifest = JSON.parse(await readFile(new URL('../node_modules/@bosdev/lexaflow-library/package.json', import.meta.url)))
  console.log(JSON.stringify({ packageVersion: manifest.version, node: process.version, platform: process.platform,
    keyCount, targetLocales, provider: 'offline recording adapter', providerCostUsd: 0,
    peakRssKiB: process.resourceUsage().maxRSS, rows }, null, 2))
} finally {
  await rm(cwd, { recursive: true, force: true })
}
