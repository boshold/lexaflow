import assert from 'node:assert/strict'
import { appendFile } from 'node:fs/promises'
import { createLoadedEngine as installedCreateLoadedEngine } from '../node_modules/@bosdev/lexaflow-library/dist/index.js'
export * from '../node_modules/@bosdev/lexaflow-library/dist/index.js'

// Replace only provider dispatch; CLI/config/engine/report/persistence stay installed.
export function createLoadedEngine(loaded) {
  assert.equal(loaded.config.sourceLocale, 'de')
  assert.equal(loaded.config.adapter, 'ai')
  assert.equal(loaded.config.ai.provider, 'anthropic')
  return installedCreateLoadedEngine({
    ...loaded,
    createAdapter: async () => ({
      name: 'recipe-fake',
      validateConfig() {},
      async checkStatus() { return { available: true } },
      async translateBatch(request) {
        assert.equal(request.sourceLocale, 'de')
        await appendFile('requests.jsonl', `${JSON.stringify({ locale: request.targetLocale, keys: request.texts.map(text => text.key) })}\n`)
        const stop = process.env.RECIPE_STOP
        return {
          translations: request.texts.map(text => ({ id: text.id, translatedValue: `Translated ${request.targetLocale} ${text.value}` })),
          ...(stop ? { aborted: { reason: stop } } : {}),
          usage: { requests: 1, inputTokens: 10, outputTokens: 5, costUsd: 0, paidEquivalentUsd: 0, model: 'recipe-fake', billing: 'free' },
        }
      },
    }),
  })
}
