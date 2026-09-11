import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPipeline } from '../../src/core/engine.js'
import { I18nextEmitter } from '../../src/emitters/i18next.js'
import { NuxtI18nEmitter } from '../../src/emitters/nuxt-i18n.js'
import { VueI18nEmitter } from '../../src/emitters/vue-i18n.js'
import type { TranslationAdapter } from '../../src/types/adapter.js'
import type { LexaflowConfig } from '../../src/types/config.js'
import type { OutputEmitter } from '../../src/types/emitter.js'

const testDirs: string[] = []

function createConfig(dir: string, format: LexaflowConfig['outputFormat']): LexaflowConfig {
  return {
    sourceLocale: 'en',
    targetLocales: ['de'],
    sourceFiles: ['common.json'],
    outputFormat: format,
    outputDir: join(dir, 'output'),
    lockFile: join(dir, '.lexaflow-lock.json'),
    interpolation: { prefix: '{{', suffix: '}}' },
    contextSeparator: ' > ',
    output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false },
    watch: { debounce: 500 },
    translation: { concurrency: 3, retries: 0, failureMode: 'continue' },
    validation: {
      keyCollisions: true,
      crossFileCollisions: true,
      requiredSuffixes: [],
      orphanedKeys: 'ignore',
      dollarCheck: true,
      consistentInterpolation: true,
    },
    adapter: 'mock',
  }
}

function writeSource(dir: string, one = 'One item'): void {
  writeFileSync(join(dir, 'common.json'), JSON.stringify({
    cart: { items: { $one: one, $other: '{{count}} items' } },
    hello: 'Hello',
  }))
}

function createAdapter(translatedIds: string[]): TranslationAdapter {
  return {
    name: 'mock',
    translateBatch: vi.fn(async (request) => ({
      translations: request.texts.map((text) => {
        translatedIds.push(text.id)
        return { id: text.id, translatedValue: `[${text.id}] ${text.value}` }
      }),
      billedCharacters: 0,
    })),
    checkStatus: vi.fn(async () => ({ available: true })),
    validateConfig: vi.fn(),
  }
}

function readOutput(dir: string): unknown {
  return JSON.parse(readFileSync(join(dir, 'output', 'de.json'), 'utf-8'))
}

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe.each([
  ['i18next', new I18nextEmitter({ namespaceMode: 'merge' })],
  ['vue-i18n', new VueI18nEmitter({ namespaceMode: 'merge' })],
  ['nuxt-i18n', new NuxtI18nEmitter({ namespaceMode: 'merge' })],
] satisfies Array<[LexaflowConfig['outputFormat'], OutputEmitter]>)('%s plural stability', (format, emitter) => {
  it('keeps forms stable across repeated, changed-form, and filtered-force runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), `lexaflow-${format}-`))
    testDirs.push(dir)
    writeSource(dir)
    const translatedIds: string[] = []
    const adapter = createAdapter(translatedIds)
    const ctx = { config: createConfig(dir, format), adapter, emitter, cwd: dir }

    const first = await runPipeline(ctx)
    expect(first.translated).toBe(3)
    expect(translatedIds).toEqual([
      'common::cart.items::one::',
      'common::cart.items::other::',
      'common::hello::::',
    ])
    const firstOutput = readOutput(dir)

    translatedIds.length = 0
    const second = await runPipeline(ctx)
    expect(second.translated).toBe(0)
    expect(translatedIds).toEqual([])
    expect(readOutput(dir)).toEqual(firstOutput)

    translatedIds.length = 0
    writeSource(dir, 'Exactly one item')
    const changed = await runPipeline(ctx)
    expect(changed.translated).toBe(1)
    expect(translatedIds).toEqual(['common::cart.items::one::'])
    const changedOutput = readOutput(dir)
    expect(changedOutput).not.toEqual(firstOutput)

    translatedIds.length = 0
    const forced = await runPipeline(ctx, { force: true, keys: ['hello'] })
    expect(forced.translated).toBe(1)
    expect(translatedIds).toEqual(['common::hello::::'])
    expect(readOutput(dir)).toEqual(changedOutput)
  })
})
