import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { runPipeline } from '../../src/core/engine.js'
import { I18nextEmitter } from '../../src/emitters/i18next.js'
import type { TranslateBatchRequest, TranslationAdapter } from '../../src/types/adapter.js'
import type { AiConfig, LexaflowConfig } from '../../src/types/config.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'

const testDirs: string[] = []

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const translation = { concurrency: 1, retries: 2, failureMode: 'continue' } as const

function setup(review: AiConfig['review']): { dir: string; config: LexaflowConfig; ai: AiConfig } {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-flagged-leftover-'))
  testDirs.push(dir)
  writeFileSync(join(dir, 'common.json'), JSON.stringify({
    edit: 'Lieferung bearbeiten',
    open: 'Kran öffnen',
  }))
  const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review, batchSize: 10 })
  const config: LexaflowConfig = {
    sourceLocale: 'de',
    targetLocales: ['en'],
    sourceFiles: ['common.json'],
    outputFormat: 'i18next',
    outputDir: join(dir, 'output'),
    lockFile: join(dir, '.lexaflow-lock.json'),
    interpolation: { prefix: '{{', suffix: '}}' },
    contextSeparator: ' > ',
    output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false },
    watch: { debounce: 500 },
    translation,
    validation: {
      keyCollisions: true,
      crossFileCollisions: true,
      requiredSuffixes: [],
      orphanedKeys: 'ignore',
      dollarCheck: true,
      consistentInterpolation: true,
    },
    adapter: 'ai',
    ai,
  }
  return { dir, config, ai }
}

function recordingAdapter(requests: TranslateBatchRequest[]): TranslationAdapter {
  return {
    name: 'ai',
    async translateBatch(request) {
      requests.push(request)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }
    },
    async checkStatus() {
      return { available: true }
    },
    validateConfig() {},
  }
}

describe('flagged review with the leftover check', () => {
  it('sends a value that keeps a source word to the review model and writes the correction', async () => {
    const { dir, config, ai } = setup('flagged')
    const model = scriptedModel([{
      json: { items: [{ id: '1', text: 'Edit Lieferung' }, { id: '2', text: 'Open crane' }] },
    }])
    const reviewModel = scriptedModel([{
      json: { corrections: [{ id: '1', text: 'Edit delivery', reason: 'German word left' }] },
    }])
    const adapter = new AiAdapter(ai, translation, { model, reviewModel, interpolation: config.interpolation })

    const result = await runPipeline({ config, adapter, emitter: new I18nextEmitter({ namespaceMode: 'merge' }), cwd: dir })

    expect(result).toMatchObject({ translated: 2, failed: 0, reviewFlagged: { en: { flagged: 1, total: 2 } } })
    expect(JSON.parse(readFileSync(join(dir, 'output', 'en.json'), 'utf8'))).toEqual({
      edit: 'Edit delivery',
      open: 'Open crane',
    })
    const prompt = JSON.stringify(reviewModel.doGenerateCalls[0]!.prompt)
    expect(prompt).toContain('leftover: source-language words: Lieferung')
    expect(prompt).not.toContain('Kran öffnen')
  })

  it('builds no leftover index with review true or false, or with the check off', async () => {
    for (const review of [true, false] as const) {
      const { dir, config } = setup(review)
      const requests: TranslateBatchRequest[] = []
      await runPipeline({ config, adapter: recordingAdapter(requests), emitter: new I18nextEmitter({ namespaceMode: 'merge' }), cwd: dir })
      expect(requests).toHaveLength(1)
      expect(requests[0]!.leftover).toBeUndefined()
    }
    const { dir, config } = setup('flagged')
    const requests: TranslateBatchRequest[] = []
    await runPipeline({
      config: { ...config, qa: { severity: { leftover: 'off' } } },
      adapter: recordingAdapter(requests),
      emitter: new I18nextEmitter({ namespaceMode: 'merge' }),
      cwd: dir,
    })
    expect(requests[0]!.leftover).toBeUndefined()
  })

  it('passes the index and the outputs of the other locales with review flagged', async () => {
    const { dir, config } = setup('flagged')
    writeFileSync(join(dir, 'common.json'), JSON.stringify({ edit: 'Lieferung bearbeiten', open: 'Kran öffnen' }))
    mkdirSync(join(dir, 'output'))
    writeFileSync(join(dir, 'output', 'fr.json'), JSON.stringify({ edit: 'Modifier la livraison' }))
    const requests: TranslateBatchRequest[] = []
    await runPipeline({
      config: { ...config, targetLocales: ['en', 'fr'] },
      adapter: recordingAdapter(requests),
      emitter: new I18nextEmitter({ namespaceMode: 'merge' }),
      cwd: dir,
    })
    expect(requests).toHaveLength(2)
    expect(requests[0]!.leftover?.index).toBeDefined()
    expect(requests[0]!.leftover?.otherTargets?.('common::edit::::')).toEqual(['Modifier la livraison'])
    expect(requests[1]!.leftover?.otherTargets?.('common::edit::::')).toEqual([])
  })
})
