import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPipeline } from '../../src/core/engine.js'
import { hash } from '../../src/lock/hasher.js'
import { LockManager } from '../../src/lock/manager.js'
import { I18nextEmitter } from '../../src/emitters/i18next.js'
import { NuxtI18nEmitter } from '../../src/emitters/nuxt-i18n.js'
import { VueI18nEmitter } from '../../src/emitters/vue-i18n.js'
import type { TranslateBatchRequest, TranslationAdapter } from '../../src/types/adapter.js'
import type { LexaflowConfig } from '../../src/types/config.js'
import type { OutputEmitter } from '../../src/types/emitter.js'

const testDirs: string[] = []

function createConfig(
  dir: string,
  format: LexaflowConfig['outputFormat'],
  targetLocale = 'de',
): LexaflowConfig {
  return {
    sourceLocale: 'en',
    targetLocales: [targetLocale],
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

function writeSource(dir: string, one = 'One item', other = '{{count}} items'): void {
  writeFileSync(join(dir, 'common.json'), JSON.stringify({
    cart: { items: { $one: one, $other: other } },
    hello: 'Hello',
  }))
}

function createAdapter(
  translatedIds: string[],
  requests?: TranslateBatchRequest[],
  pluralGeneration = false,
): TranslationAdapter {
  return {
    name: 'mock',
    ...(pluralGeneration ? { capabilities: { pluralGeneration: true } } : {}),
    translateBatch: vi.fn(async (request: TranslateBatchRequest) => {
      requests?.push(request)
      return {
        translations: request.texts.map((text) => {
          translatedIds.push(text.id)
          return { id: text.id, translatedValue: `[${text.id}] ${text.value}` }
        }),
        billedCharacters: 0,
      }
    }),
    checkStatus: vi.fn(async () => ({ available: true })),
    validateConfig: vi.fn(),
  }
}

function readOutput(dir: string, locale = 'de'): unknown {
  return JSON.parse(readFileSync(join(dir, 'output', `${locale}.json`), 'utf-8'))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readCart(dir: string, locale: string): Record<string, unknown> {
  const output = readOutput(dir, locale)
  if (!isRecord(output)) throw new Error('Expected object output')
  const cart = output.cart
  if (!isRecord(cart)) throw new Error('Expected cart object')
  return cart
}

function readCartItems(dir: string, locale: string): string {
  const items = readCart(dir, locale).items
  if (typeof items !== 'string') throw new Error('Expected cart.items string')
  return items
}

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('target plural generation', () => {
  it('generates Polish i18next forms once and preserves them with prune', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-plural-pl-'))
    testDirs.push(dir)
    writeSource(dir)
    const translatedIds: string[] = []
    const requests: TranslateBatchRequest[] = []
    const adapter = createAdapter(translatedIds, requests, true)
    const config = createConfig(dir, 'i18next', 'pl')
    config.validation.orphanedKeys = 'error'
    const ctx = { config, adapter, emitter: new I18nextEmitter({ namespaceMode: 'merge' }), cwd: dir }

    const first = await runPipeline(ctx)
    expect(first.translated).toBe(5)
    expect(translatedIds).toEqual([
      'common::cart.items::one::',
      'common::cart.items::other::',
      'common::hello::::',
      'common::cart.items::few::',
      'common::cart.items::many::',
    ])
    expect(requests[0]?.targetPluralForms).toEqual(['one', 'few', 'many', 'other'])
    expect(requests[0]?.texts.filter(text => text.generated)).toEqual([
      expect.objectContaining({ id: 'common::cart.items::few::', pluralForm: 'few', generated: true }),
      expect.objectContaining({ id: 'common::cart.items::many::', pluralForm: 'many', generated: true }),
    ])
    const lock = await new LockManager(config.lockFile).read()
    expect(lock.entries['common::cart.items::few::']?.sourceHash).toBe(hash('{{count}} items'))
    expect(lock.entries['common::cart.items::many::']?.sourceHash).toBe(hash('{{count}} items'))
    expect(readOutput(dir, 'pl')).toMatchObject({
      cart: {
        items_one: expect.any(String),
        items_few: expect.any(String),
        items_many: expect.any(String),
        items_other: expect.any(String),
      },
    })

    translatedIds.length = 0
    const second = await runPipeline(ctx)
    expect(second).toMatchObject({ translated: 0, failed: 0, errors: [] })
    expect(translatedIds).toEqual([])

    expect((await runPipeline(ctx, { prune: true })).translated).toBe(0)
    expect(Object.keys(readCart(dir, 'pl'))).toEqual([
      'items_few',
      'items_many',
      'items_one',
      'items_other',
    ])
  })

  it('retranslates generated forms when source other changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-plural-change-'))
    testDirs.push(dir)
    writeSource(dir)
    const translatedIds: string[] = []
    const adapter = createAdapter(translatedIds, undefined, true)
    const ctx = {
      config: createConfig(dir, 'i18next', 'pl'),
      adapter,
      emitter: new I18nextEmitter({ namespaceMode: 'merge' }),
      cwd: dir,
    }
    await runPipeline(ctx)

    translatedIds.length = 0
    writeSource(dir, 'One item', '{{count}} total items')
    expect((await runPipeline(ctx)).translated).toBe(3)
    expect(translatedIds).toEqual([
      'common::cart.items::other::',
      'common::cart.items::few::',
      'common::cart.items::many::',
    ])
  })

  it('keeps vue-i18n generation opt-in', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-plural-vue-'))
    testDirs.push(dir)
    writeSource(dir)
    const emitter = new VueI18nEmitter({ namespaceMode: 'merge' })
    const defaultIds: string[] = []
    const defaultCtx = {
      config: createConfig(dir, 'vue-i18n', 'pl'),
      adapter: createAdapter(defaultIds, undefined, true),
      emitter,
      cwd: dir,
    }

    await runPipeline(defaultCtx)
    expect(defaultIds.filter(id => id.includes('cart.items'))).toHaveLength(2)
    expect(readCartItems(dir, 'pl').split(' | ')).toHaveLength(2)

    rmSync(join(dir, 'output'), { recursive: true, force: true })
    rmSync(join(dir, '.lexaflow-lock.json'), { force: true })
    const optInIds: string[] = []
    const optInConfig = createConfig(dir, 'vue-i18n', 'pl')
    optInConfig.translation.fillPluralForms = true
    await runPipeline({
      config: optInConfig,
      adapter: createAdapter(optInIds, undefined, true),
      emitter,
      cwd: dir,
    })
    expect(optInIds.filter(id => id.includes('cart.items'))).toHaveLength(4)
    expect(readCartItems(dir, 'pl').split(' | ')).toHaveLength(4)
  })

  it('adds only generated forms to existing Vue v3 output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-plural-vue-v3-'))
    testDirs.push(dir)
    writeFileSync(join(dir, 'common.json'), JSON.stringify({
      cart: { items: { $one: 'One item', $other: '{{count}} items' } },
    }))
    const translatedIds: string[] = []
    const adapter = createAdapter(translatedIds, undefined, true)
    const config = createConfig(dir, 'vue-i18n', 'pl')
    const ctx = {
      config,
      adapter,
      emitter: new VueI18nEmitter({ namespaceMode: 'merge' }),
      cwd: dir,
    }

    await runPipeline(ctx)
    expect(readCartItems(dir, 'pl').split(' | ')).toHaveLength(2)

    translatedIds.length = 0
    config.translation.fillPluralForms = true
    const expanded = await runPipeline(ctx)
    expect(expanded).toMatchObject({ translated: 2, skipped: 2, failed: 0, errors: [] })
    expect(translatedIds).toEqual([
      'common::cart.items::few::',
      'common::cart.items::many::',
    ])
    expect(readCartItems(dir, 'pl').split(' | ')).toHaveLength(4)

    translatedIds.length = 0
    const stable = await runPipeline(ctx)
    expect(stable).toMatchObject({ translated: 0, skipped: 4, failed: 0, errors: [] })
    expect(translatedIds).toEqual([])
  })

  it('does not expand for adapters without the capability', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-plural-deepl-'))
    testDirs.push(dir)
    writeSource(dir)
    const translatedIds: string[] = []
    const config = createConfig(dir, 'i18next', 'pl')
    config.translation.fillPluralForms = true

    await runPipeline({
      config,
      adapter: createAdapter(translatedIds),
      emitter: new I18nextEmitter({ namespaceMode: 'merge' }),
      cwd: dir,
    })
    expect(translatedIds.filter(id => id.includes('cart.items'))).toHaveLength(2)
  })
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
