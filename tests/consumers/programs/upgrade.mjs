import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createEngine } from '@bosdev/lexaflow-library'

const requests = []
const engine = createEngine({
  sourceLocale: 'en',
  targetLocales: ['de'],
  sourceFiles: ['source.json'],
  outputFormat: 'vue-i18n',
  outputDir: 'out',
  adapter: {
    name: 'recording',
    validateConfig() {},
    async checkStatus() { return { available: true } },
    async translateBatch(request) {
      requests.push(request.texts.map(text => text.value))
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'DE ' + text.value })) }
    },
  },
}, { cwd: process.cwd() })

assert.equal((await engine.validate()).isValid, true)
const preview = await engine.translate({ check: true })
assert.equal(preview.pending, 1)
assert.deepEqual(requests, [])
const result = await engine.translate()
assert.equal(result.translated, 1)
assert.equal(result.failed, 0)
assert.deepEqual(requests, [['Save all settings']])
const output = await readFile('out/de.json', 'utf8')
assert.deepEqual(JSON.parse(output), { approved: 'Änderung bestätigen', automatic: 'DE Save all settings' })
const lock = await readFile('.lexaflow-lock.json', 'utf8')
const repeat = await engine.translate()
assert.equal(repeat.pending, 0)
assert.equal(repeat.translated, 0)
assert.equal(requests.length, 1)
assert.equal(await readFile('out/de.json', 'utf8'), output)
assert.equal(await readFile('.lexaflow-lock.json', 'utf8'), lock)
