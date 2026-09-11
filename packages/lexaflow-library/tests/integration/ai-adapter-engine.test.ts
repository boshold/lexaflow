import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { runPipeline } from '../../src/core/engine.js'
import { I18nextEmitter } from '../../src/emitters/i18next.js'
import type { LexaflowConfig } from '../../src/types/config.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'

const testDirs: string[] = []

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('AI adapter engine integration', () => {
  it('writes plural, placeholder, note, and lock data through runPipeline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-ai-engine-'))
    testDirs.push(dir)
    writeFileSync(join(dir, 'common.json'), JSON.stringify({
      greeting: { $value: 'Hello {{name}}', $note: 'Friendly welcome' },
      items: { $one: 'One item', $other: '{{count}} items', $note: 'Shopping cart count' },
    }))
    const ai = AiConfigSchema.parse({
      provider: 'google',
      apiKey: 'not-a-real-key',
      review: false,
      batchSize: 10,
    })
    const translation = { concurrency: 1, retries: 2, failureMode: 'continue' } as const
    const model = scriptedModel([{
      json: {
        items: [
          { id: '1', text: 'Hallo <x id="1">name</x>' },
          { id: '2', text: 'Ein Artikel' },
          { id: '3', text: '<x id="1">count</x> Artikel' },
        ],
      },
    }])
    const adapter = new AiAdapter(ai, translation, {
      model,
      priceLookup: tokens => (tokens.inputTokens + tokens.outputTokens * 2) / 1_000_000,
    })
    const config: LexaflowConfig = {
      sourceLocale: 'en',
      targetLocales: ['de'],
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

    const result = await runPipeline({
      config,
      adapter,
      emitter: new I18nextEmitter({ namespaceMode: 'merge' }),
      cwd: dir,
    })

    expect(result).toMatchObject({
      translated: 3,
      failed: 0,
      usage: {
        perLocale: { de: { requests: 1, inputTokens: 10, outputTokens: 5, paidEquivalentUsd: 0.00002 } },
        total: { requests: 1, inputTokens: 10, outputTokens: 5, paidEquivalentUsd: 0.00002 },
      },
    })
    expect(JSON.parse(readFileSync(join(dir, 'output', 'de.json'), 'utf8'))).toEqual({
      greeting: 'Hallo {{name}}',
      items_one: 'Ein Artikel',
      items_other: '{{count}} Artikel',
    })
    const lock: unknown = JSON.parse(readFileSync(join(dir, '.lexaflow-lock.json'), 'utf8'))
    expect(lock).toMatchObject({
      version: 3,
      entries: {
        'common::greeting::::': { targets: { de: expect.any(String) } },
        'common::items::one::': { targets: { de: expect.any(String) } },
        'common::items::other::': { targets: { de: expect.any(String) } },
      },
    })
  })
})
