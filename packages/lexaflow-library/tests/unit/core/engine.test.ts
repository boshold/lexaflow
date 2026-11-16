import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { hash } from '../../../src/lock/hasher.js'
import { TranslationLockSchema } from '../../../src/lock/schema.js'

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  return { createLogger: () => logger }
})

import { runPipeline, assertUniqueEntryIds } from '../../../src/core/engine.js'
import { RunStoppedError } from '../../../src/core/errors.js'
import { createLogger } from '../../../src/utils/logger.js'
import { VueI18nEmitter } from '../../../src/emitters/vue-i18n.js'
import { NuxtI18nEmitter } from '../../../src/emitters/nuxt-i18n.js'
import type { EngineContext } from '../../../src/core/engine.js'
import type { TranslationAdapter, TranslateBatchRequest, TranslateBatchResult } from '../../../src/types/adapter.js'
import type { OutputEmitter, OutputInterpolationConfig } from '../../../src/types/emitter.js'
import type { LexaflowConfig } from '../../../src/types/config.js'
import type { TranslatedEntry, TranslationEntry } from '../../../src/types/entry.js'

let testDir: string

function createTestDir(): string {
  const dir = resolve(tmpdir(), `lexaflow-engine-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(dir, 'src'))
  mkdirSync(join(dir, 'output'), { recursive: true })
  return dir
}

function writeSourceFile(dir: string, name: string, content: Record<string, unknown>) {
  writeFileSync(join(dir, 'src', name), JSON.stringify(content, null, 2))
}

function createMockAdapter(translateFn?: (texts: TranslateBatchRequest['texts']) => TranslateBatchResult): TranslationAdapter {
  return {
    name: 'mock',
    translateBatch: vi.fn(async (request) => {
      if (translateFn) return translateFn(request.texts)
      return {
        translations: request.texts.map((t) => ({
          id: t.id,
          translatedValue: `[DE] ${t.value}`,
        })),
        billedCharacters: 10,
      }
    }),
    checkStatus: vi.fn(async () => ({ available: true })),
    validateConfig: vi.fn(),
  }
}

function createMockEmitter(): OutputEmitter {
  return {
    name: 'mock',
    emit: vi.fn((entries: TranslatedEntry[], locale: string, ns: string) => {
      const obj: Record<string, string> = {}
      for (const entry of entries) obj[entry.key] = entry.translatedValue
      return JSON.stringify(obj, null, 2)
    }),
    parse: vi.fn((content: string) => {
      try {
        const obj = JSON.parse(content) as Record<string, string>
        return Object.entries(obj).map(([key, value]) => ({
          key,
          value,
          namespace: '',
          baseKey: key,
        }))
      } catch {
        return []
      }
    }),
    getOutputPath: vi.fn((outputDir: string, locale: string, ns: string) =>
      join(outputDir, locale, `${ns}.json`),
    ),
    getInterpolationConfig: vi.fn((): OutputInterpolationConfig => ({
      prefix: '{{',
      suffix: '}}',
    })),
  }
}

function createConfig(dir: string, overrides?: Partial<LexaflowConfig>): LexaflowConfig {
  return {
    sourceLocale: 'en',
    targetLocales: ['de'],
    sourceFiles: ['src/**/*.json'],
    outputFormat: 'vue-i18n',
    outputDir: join(dir, 'output'),
    lockFile: join(dir, '.lexaflow-lock.json'),
    interpolation: { prefix: '{{', suffix: '}}' },
    contextSeparator: ' > ',
    output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false },
    watch: { debounce: 500 },
    translation: { concurrency: 3, retries: 3, failureMode: 'continue' },
    validation: {
      keyCollisions: true,
      crossFileCollisions: true,
      requiredSuffixes: [],
      orphanedKeys: 'ignore',
      dollarCheck: true,
      consistentInterpolation: true,
    },
    adapter: 'mock',
    ...overrides,
  } as LexaflowConfig
}

function createCtx(dir: string, adapter?: TranslationAdapter, emitter?: OutputEmitter, configOverrides?: Partial<LexaflowConfig>): EngineContext {
  return {
    config: createConfig(dir, configOverrides),
    adapter: adapter ?? createMockAdapter(),
    emitter: emitter ?? createMockEmitter(),
    cwd: dir,
  }
}

describe('engine (runPipeline)', () => {
  beforeEach(() => {
    testDir = createTestDir()
  })

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true })
  })

  it('full pipeline: parse → normalize → validate → diff → translate → merge → emit', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home', 'nav.about': 'About' })

    const adapter = createMockAdapter()
    const emitter = createMockEmitter()
    const ctx = createCtx(testDir, adapter, emitter)
    const result = await runPipeline(ctx)

    expect(result.translated).toBe(2)
    expect(result.errors).toHaveLength(0)
    expect(adapter.translateBatch).toHaveBeenCalled()
    expect(emitter.emit).toHaveBeenCalled()
  })

  it('dry run: no API calls, no file writes', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })

    const adapter = createMockAdapter()
    const emitter = createMockEmitter()
    const ctx = createCtx(testDir, adapter, emitter)
    const result = await runPipeline(ctx, { dry: true })

    expect(adapter.translateBatch).not.toHaveBeenCalled()
    expect(emitter.emit).not.toHaveBeenCalled()
    expect(result.translated).toBe(0)
    const logger = createLogger('test')
    expect(logger.debug).toHaveBeenCalledWith(
      'Prepared de: 1 work item(s), 1 request item(s), 0 raw',
    )
    expect(logger.debug).toHaveBeenCalledWith(expect.stringMatching(/^Dry run completed in \d+ms$/))
  })

  it('check mode: counts pending work without an adapter, writes or estimates', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home', 'nav.about': 'About' })
    const resolve = vi.fn((): TranslationAdapter => { throw new Error('adapter must not be built') })
    const emitter = createMockEmitter()
    const ctx: EngineContext = { ...createCtx(testDir, undefined, emitter), adapter: { resolve } }

    const result = await runPipeline(ctx, { check: true, maxCost: 1 })

    expect(result).toMatchObject({ translated: 0, pending: 2, failed: 0 })
    expect(result.estimate).toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
    expect(emitter.emit).not.toHaveBeenCalled()
    expect(existsSync(join(testDir, '.lexaflow-lock.json'))).toBe(false)
  })

  it('builds a lazy adapter only when a request is needed', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })
    const missingKey = new Error('AI_KEY_MISSING: no API key')
    const resolve = vi.fn((): TranslationAdapter => { throw missingKey })
    const lazy = (): EngineContext => ({ ...createCtx(testDir), adapter: { resolve } })

    // nothing matches the key filter: no request, so no provider or key is needed
    await expect(runPipeline(lazy(), { keys: 'nothing.*' })).resolves.toMatchObject({ translated: 0, failed: 0 })
    expect(resolve).not.toHaveBeenCalled()

    await expect(runPipeline(lazy())).rejects.toThrow(missingKey)
    expect(resolve).toHaveBeenCalledTimes(1)

    const adapter = createMockAdapter()
    const working: EngineContext = { ...createCtx(testDir), adapter: { resolve: () => adapter } }
    await expect(runPipeline(working)).resolves.toMatchObject({ translated: 1 })
  })

  it('keeps whitespace inside placeholders of the source', async () => {
    writeSourceFile(testDir, 'common.json', { greeting: 'Hello {{ name }}, {{count}} new' })
    const adapter = createMockAdapter(texts => ({
      translations: texts.map(text => ({ id: text.id, translatedValue: 'Hallo <x id="1">name</x>, <x id="2">count</x> neu' })),
    }))
    const emitter = createMockEmitter()
    await runPipeline(createCtx(testDir, adapter, emitter))

    const emitted = vi.mocked(emitter.emit).mock.calls[0]![0]
    expect(emitted.map(entry => entry.translatedValue)).toEqual(['Hallo {{ name }}, {{count}} neu'])
  })

  it('force mode: all keys translated', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })

    // Pre-populate lock so key would normally be unchanged
    const lockContent = {
      version: 2,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('[DE] Home') },
        },
      },
    }
    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify(lockContent))

    // Write existing output so unchanged keys can be read
    mkdirSync(join(testDir, 'output', 'de'), { recursive: true })
    writeFileSync(join(testDir, 'output', 'de', 'common.json'), JSON.stringify({ 'nav.home': '[DE] Home' }))

    const adapter = createMockAdapter()
    const ctx = createCtx(testDir, adapter)
    const result = await runPipeline(ctx, { force: true })

    expect(adapter.translateBatch).toHaveBeenCalled()
    expect(result.translated).toBeGreaterThan(0)
  })

  it('locale filter: only specified locales processed', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })

    const adapter = createMockAdapter()
    const ctx = createCtx(testDir, adapter, undefined, { targetLocales: ['de', 'fr', 'es'] })
    const result = await runPipeline(ctx, { locales: ['fr'] })

    const call = vi.mocked(adapter.translateBatch).mock.calls[0][0]
    expect(call.targetLocale).toBe('fr')
  })

  it('key filter: only matching keys translated', async () => {
    writeSourceFile(testDir, 'common.json', {
      'nav.home': 'Home',
      'nav.about': 'About',
      'dashboard.title': 'Dashboard',
    })

    const adapter = createMockAdapter()
    const ctx = createCtx(testDir, adapter)
    const result = await runPipeline(ctx, { keys: 'nav.*' })

    const call = vi.mocked(adapter.translateBatch).mock.calls[0][0]
    const translatedKeys = call.texts.map((t) => t.key)
    expect(translatedKeys).toContain('nav.home')
    expect(translatedKeys).toContain('nav.about')
    expect(translatedKeys).not.toContain('dashboard.title')
  })

  it('passes entry metadata and forms to the adapter', async () => {
    writeSourceFile(testDir, 'common.json', {
      greeting: {
        '$female.$one': 'Hello',
        $note: 'Short greeting',
        $maxLength: 24,
      },
    })

    const adapter = createMockAdapter()
    const ctx = createCtx(testDir, adapter)
    await runPipeline(ctx)

    const call = vi.mocked(adapter.translateBatch).mock.calls[0][0]
    expect(call.texts).toEqual([
      expect.objectContaining({
        key: 'greeting',
        note: 'Short greeting',
        maxLength: 24,
        pluralForm: 'one',
        contextVariant: 'female',
      }),
    ])
  })

  it('atomic write: output files created', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })

    const emitter = createMockEmitter()
    const ctx = createCtx(testDir, undefined, emitter)
    await runPipeline(ctx)

    // Verify output directory was created and files written
    const outputDir = join(testDir, 'output')
    expect(existsSync(outputDir)).toBe(true)
  })

  it('source locale generation', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })

    const emitter = createMockEmitter()
    const ctx = createCtx(testDir, undefined, emitter)
    await runPipeline(ctx)

    // emitter.emit should be called for source locale too
    const emitCalls = vi.mocked(emitter.emit).mock.calls
    const sourceCall = emitCalls.find((c) => c[1] === 'en')
    expect(sourceCall).toBeDefined()
  })

  it('error aggregation: adapter errors collected', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })

    const adapter = createMockAdapter((texts) => ({
      translations: [],
      billedCharacters: 0,
      errors: [{ id: texts[0]!.id, error: 'API rate limit' }],
    }))

    const ctx = createCtx(testDir, adapter)
    const result = await runPipeline(ctx)

    expect(result.failed).toBeGreaterThan(0)
    expect(result.errors).toContainEqual(
      expect.objectContaining({ key: 'nav.home', error: 'API rate limit' }),
    )
  })

  it('empty source: no output written', async () => {
    // No source files written
    const adapter = createMockAdapter()
    const emitter = createMockEmitter()
    const ctx = createCtx(testDir, adapter, emitter)
    const result = await runPipeline(ctx)

    expect(result.translated).toBe(0)
    expect(adapter.translateBatch).not.toHaveBeenCalled()
    expect(emitter.emit).not.toHaveBeenCalled()
  })

  it('id-based pairing: reversed adapter order still pairs correctly', async () => {
    writeSourceFile(testDir, 'common.json', { 'a': 'Alpha', 'b': 'Beta' })

    const adapter = createMockAdapter((texts) => ({
      translations: [...texts].reverse().map((t) => ({
        id: t.id,
        translatedValue: `[DE] ${t.value}`,
      })),
      billedCharacters: 10,
    }))
    const emitter = createMockEmitter()
    const ctx = createCtx(testDir, adapter, emitter)
    const result = await runPipeline(ctx)

    expect(result.translated).toBe(2)
    const emitCalls = vi.mocked(emitter.emit).mock.calls
    const deCall = emitCalls.find((c) => c[1] === 'de')
    const entries = deCall![0] as TranslatedEntry[]
    const aEntry = entries.find((e) => e.key === 'a')
    const bEntry = entries.find((e) => e.key === 'b')
    expect(aEntry!.translatedValue).toBe('[DE] Alpha')
    expect(bEntry!.translatedValue).toBe('[DE] Beta')
  })

  it('dry-run: skipped excludes filtered keys, pending shows count', async () => {
    writeSourceFile(testDir, 'common.json', {
      'nav.home': 'Home',
      'nav.about': 'About',
      'dashboard.title': 'Dashboard',
    })

    const ctx = createCtx(testDir)
    const result = await runPipeline(ctx, { dry: true, keys: 'nav.*' })

    expect(result.translated).toBe(0)
    expect(result.pending).toBe(2)
    expect(result.skipped).toBe(1)
  })

  it('missingPerLocale: translates locale-specific missing entries', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })

    // Lock has translation for de but not fr
    const lockContent = {
      version: 2,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('[DE] Home') },
        },
      },
    }
    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify(lockContent))

    // Write existing output for de so unchanged keys can be read
    mkdirSync(join(testDir, 'output', 'de'), { recursive: true })
    writeFileSync(join(testDir, 'output', 'de', 'common.json'), JSON.stringify({ 'nav.home': '[DE] Home' }))

    const adapter = createMockAdapter()
    const ctx = createCtx(testDir, adapter, undefined, { targetLocales: ['de', 'fr'] })
    const result = await runPipeline(ctx)

    // de should be skipped (unchanged + has translation), fr should be translated via missingPerLocale
    const calls = vi.mocked(adapter.translateBatch).mock.calls
    const frCall = calls.find(c => c[0].targetLocale === 'fr')
    expect(frCall).toBeDefined()
    expect(frCall![0].texts).toHaveLength(1)
    expect(frCall![0].texts[0]!.key).toBe('nav.home')

    // de should not be called (already translated, hash unchanged)
    const deCall = calls.find(c => c[0].targetLocale === 'de')
    expect(deCall).toBeUndefined()
  })

  it('persists a migrated lock when plain entries need no translation', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })
    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify({
      version: 2,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('[DE] Home') },
        },
      },
    }))
    mkdirSync(join(testDir, 'output', 'de'), { recursive: true })
    writeFileSync(
      join(testDir, 'output', 'de', 'common.json'),
      JSON.stringify({ 'nav.home': '[DE] Home' }),
    )

    const adapter = createMockAdapter()
    const result = await runPipeline(createCtx(testDir, adapter))

    expect(result.translated).toBe(0)
    expect(adapter.translateBatch).not.toHaveBeenCalled()
    const written = TranslationLockSchema.parse(
      JSON.parse(readFileSync(join(testDir, '.lexaflow-lock.json'), 'utf-8')),
    )
    expect(written.version).toBe(6)
    expect(written.entries['common::nav.home::::']).toBeDefined()
    expect(written.entries['common::nav.home']).toBeUndefined()
  })

  it('prune: removes orphaned keys from lock', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })

    // Lock has an orphaned key
    const lockContent = {
      version: 2,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('[DE] Home') },
        },
        'common::nav.old': {
          sourceHash: hash('Old'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('[DE] Old') },
        },
      },
    }
    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify(lockContent))

    // Write existing output so unchanged keys can be read
    mkdirSync(join(testDir, 'output', 'de'), { recursive: true })
    writeFileSync(join(testDir, 'output', 'de', 'common.json'), JSON.stringify({ 'nav.home': '[DE] Home', 'nav.old': '[DE] Old' }))

    const ctx = createCtx(testDir)
    await runPipeline(ctx, { prune: true })

    const lockAfter = JSON.parse(readFileSync(join(testDir, '.lexaflow-lock.json'), 'utf-8'))
    expect(lockAfter.version).toBe(6)
    expect(lockAfter.entries['common::nav.home::::']).toBeDefined()
    expect(lockAfter.entries['common::nav.old::::']).toBeUndefined()
  })

  it('--keys preserves non-matching keys in output', async () => {
    writeSourceFile(testDir, 'common.json', {
      'nav.home': 'Home',
      'nav.about': 'About',
      'dashboard.title': 'Dashboard',
    })

    // First run: translate everything
    const adapter = createMockAdapter()
    const emitter = createMockEmitter()
    const ctx = createCtx(testDir, adapter, emitter)
    await runPipeline(ctx)

    // Second run: only re-translate nav.* keys
    const adapter2 = createMockAdapter()
    const emitter2 = createMockEmitter()
    const ctx2 = createCtx(testDir, adapter2, emitter2)
    await runPipeline(ctx2, { force: true, keys: 'nav.*' })

    // Output should contain all 3 keys, not just the 2 nav keys
    const emitCalls = vi.mocked(emitter2.emit).mock.calls
    const deCall = emitCalls.find((c) => c[1] === 'de')
    expect(deCall).toBeDefined()
    const entries = deCall![0] as TranslatedEntry[]
    const keys = entries.map(e => e.key)
    expect(keys).toContain('nav.home')
    expect(keys).toContain('nav.about')
    expect(keys).toContain('dashboard.title')
  })

  it('keeps the existing output and lock entry of a value whose retranslation failed', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home', 'nav.about': 'About' })
    await runPipeline(createCtx(testDir))
    const lockBefore = JSON.parse(readFileSync(join(testDir, '.lexaflow-lock.json'), 'utf-8'))

    const failing = createMockAdapter(texts => ({
      translations: texts.filter(text => text.key !== 'nav.home').map(text => ({ id: text.id, translatedValue: `[NEW] ${text.value}` })),
      errors: texts.filter(text => text.key === 'nav.home').map(text => ({ id: text.id, error: 'verification failed' })),
    }))
    const emitter = createMockEmitter()
    const result = await runPipeline(createCtx(testDir, failing, emitter), { force: true })

    expect(result.failed).toBe(1)
    const deCall = vi.mocked(emitter.emit).mock.calls.find(call => call[1] === 'de')
    const values = Object.fromEntries((deCall![0] as TranslatedEntry[]).map(entry => [entry.key, entry.translatedValue]))
    expect(values).toEqual({ 'nav.home': '[DE] Home', 'nav.about': '[NEW] About' })
    const lockAfter = JSON.parse(readFileSync(join(testDir, '.lexaflow-lock.json'), 'utf-8'))
    expect(lockAfter.entries['common::nav.home::::']).toEqual(lockBefore.entries['common::nav.home::::'])
  })

  it('--keys without --force preserves non-matching keys', async () => {
    writeSourceFile(testDir, 'common.json', {
      'nav.home': 'Home',
      'nav.about': 'About Changed',
      'dashboard.title': 'Dashboard Changed',
    })

    // Pre-populate lock and output with old translations
    const lockContent = {
      version: 2,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('[DE] Home') },
        },
        'common::nav.about': {
          sourceHash: hash('About'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('[DE] About') },
        },
        'common::dashboard.title': {
          sourceHash: hash('Dashboard'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('[DE] Dashboard') },
        },
      },
    }
    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify(lockContent))
    mkdirSync(join(testDir, 'output', 'de'), { recursive: true })
    writeFileSync(join(testDir, 'output', 'de', 'common.json'), JSON.stringify({
      'nav.home': '[DE] Home',
      'nav.about': '[DE] About',
      'dashboard.title': '[DE] Dashboard',
    }))

    // Only translate nav.about (changed + matches filter)
    const adapter = createMockAdapter()
    const emitter = createMockEmitter()
    const ctx = createCtx(testDir, adapter, emitter)
    await runPipeline(ctx, { keys: 'nav.*' })

    const emitCalls = vi.mocked(emitter.emit).mock.calls
    const deCall = emitCalls.find((c) => c[1] === 'de')
    expect(deCall).toBeDefined()
    const entries = deCall![0] as TranslatedEntry[]
    const keys = entries.map(e => e.key)
    // All keys preserved, not just the filtered ones
    expect(keys).toContain('nav.home')
    expect(keys).toContain('nav.about')
    expect(keys).toContain('dashboard.title')
  })

  it('multiple source files: processed alphabetically', async () => {
    writeSourceFile(testDir, 'b-file.json', { 'b.key': 'B' })
    writeSourceFile(testDir, 'a-file.json', { 'a.key': 'A' })

    const adapter = createMockAdapter()
    const ctx = createCtx(testDir, adapter)
    const result = await runPipeline(ctx)

    // Both files processed
    expect(result.translated).toBe(2)
    const call = vi.mocked(adapter.translateBatch).mock.calls[0][0]
    const keys = call.texts.map((t) => t.key)
    // a-file sorted before b-file
    expect(keys.indexOf('a.key')).toBeLessThan(keys.indexOf('b.key'))
  })

  it('$raw entries bypass adapter and copy source value', async () => {
    writeSourceFile(testDir, 'common.json', {
      'brand.name': { $raw: true, $value: 'LexaFlow' },
      'nav.home': 'Home',
    })

    const adapter = createMockAdapter()
    const emitter = createMockEmitter()
    const ctx = createCtx(testDir, adapter, emitter)
    const result = await runPipeline(ctx)

    // Both keys counted as translated
    expect(result.translated).toBe(2)

    // Adapter should only receive the non-raw key
    const call = vi.mocked(adapter.translateBatch).mock.calls[0][0]
    const adapterKeys = call.texts.map((t) => t.key)
    expect(adapterKeys).toContain('nav.home')
    expect(adapterKeys).not.toContain('brand.name')

    // Output should contain both keys with correct values
    const emitCalls = vi.mocked(emitter.emit).mock.calls
    const deCall = emitCalls.find((c) => c[1] === 'de')
    const entries = deCall![0] as TranslatedEntry[]
    const brandEntry = entries.find((e) => e.key === 'brand.name')
    expect(brandEntry!.translatedValue).toBe('LexaFlow')
  })

  it('$raw only source: no adapter calls', async () => {
    writeSourceFile(testDir, 'common.json', {
      'brand.name': { $raw: true, $value: 'LexaFlow' },
      'api.url': { $raw: true, $value: '/api/v1' },
    })

    const adapter = createMockAdapter()
    const ctx = createCtx(testDir, adapter)
    const result = await runPipeline(ctx)

    expect(result.translated).toBe(2)
    expect(adapter.translateBatch).not.toHaveBeenCalled()
  })

  it('drifted output: re-translates when output hash differs from lock', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })

    // Lock says source unchanged, target hash is for '[DE] Home'
    const lockContent = {
      version: 2,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('[DE] Home') },
        },
      },
    }
    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify(lockContent))

    // Write drifted output (manually edited)
    mkdirSync(join(testDir, 'output', 'de'), { recursive: true })
    writeFileSync(join(testDir, 'output', 'de', 'common.json'), JSON.stringify({ 'nav.home': 'Manually edited' }))

    const adapter = createMockAdapter()
    const ctx = createCtx(testDir, adapter)
    const result = await runPipeline(ctx)

    // Should re-translate the drifted key
    expect(adapter.translateBatch).toHaveBeenCalled()
    expect(result.translated).toBe(1)
  })

  it('plural key round trip: each form gets its own value via id join', async () => {
    writeSourceFile(testDir, 'common.json', {
      'cart.items': { $one: 'one item', $other: '{{count}} items' },
    })

    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify({
      version: 2,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::cart.items': {
          sourceHash: hash('{{count}} items'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('[DE] {{count}} items') },
        },
      },
    }))

    // Adapter joins by id and prefixes each form distinctly
    const adapter = createMockAdapter((texts) => ({
      translations: texts.map((t) => ({ id: t.id, translatedValue: `[DE] ${t.value}` })),
      billedCharacters: 10,
    }))
    const emitter = createMockEmitter()
    const ctx = createCtx(testDir, adapter, emitter)
    const result = await runPipeline(ctx)

    expect(result.translated).toBe(2)

    // Both plural forms must be present with the correct pluralForm and value
    const call = vi.mocked(adapter.translateBatch).mock.calls.find((c) => c[0].targetLocale === 'de')!
    const ids = call[0].texts.map((t) => t.id).sort()
    expect(ids).toEqual(['common::cart.items::one::', 'common::cart.items::other::'])

    const deCall = vi.mocked(emitter.emit).mock.calls.find((c) => c[1] === 'de')!
    const entries = (deCall[0] as TranslatedEntry[]).filter((e) => e.key === 'cart.items')
    const one = entries.find((e) => e.pluralForm === 'one')
    const other = entries.find((e) => e.pluralForm === 'other')
    expect(one!.translatedValue).toBe('[DE] one item')
    expect(other!.translatedValue).toContain('items')
    expect(one!.translatedValue).not.toBe(other!.translatedValue)

    const lock = JSON.parse(
      readFileSync(join(testDir, '.lexaflow-lock.json'), 'utf-8'),
    ) as { version: number; entries: Record<string, unknown> }
    expect(lock.version).toBe(6)
    expect(lock.entries['common::cart.items::one::']).toBeDefined()
    expect(lock.entries['common::cart.items::other::']).toBeDefined()
    expect(lock.entries['common::cart.items::::']).toBeUndefined()
  })

  it('preserves a plain lock entry when the same key also has forms', async () => {
    writeSourceFile(testDir, 'common.json', {
      'cart.items': { $value: 'Items', $one: 'one item' },
    })
    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify({
      version: 3,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::cart.items::::': {
          sourceHash: hash('Items'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('[DE] Items') },
        },
      },
    }))
    mkdirSync(join(testDir, 'output', 'de'), { recursive: true })
    writeFileSync(
      join(testDir, 'output', 'de', 'common.json'),
      JSON.stringify({ 'cart.items': '[DE] Items' }),
    )

    await runPipeline(createCtx(testDir))

    const lock = JSON.parse(
      readFileSync(join(testDir, '.lexaflow-lock.json'), 'utf-8'),
    ) as { entries: Record<string, unknown> }
    expect(lock.entries['common::cart.items::::']).toBeDefined()
    expect(lock.entries['common::cart.items::one::']).toBeDefined()
  })

  it('assertUniqueEntryIds throws on colliding ids before the adapter is called', () => {
    const base = { namespace: 'common', value: 'x', baseKey: 'k' }
    expect(() =>
      assertUniqueEntryIds([
        { ...base, key: 'k', pluralForm: 'one' },
        { ...base, key: 'k', pluralForm: 'one' },
      ]),
    ).toThrow(/Duplicate entry id.*common::k::one::/)

    expect(() =>
      assertUniqueEntryIds([
        { ...base, key: 'k', pluralForm: 'one' },
        { ...base, key: 'k', pluralForm: 'other' },
      ]),
    ).not.toThrow()
  })

  it('legacy key fallback: translations without id join by unique key, one warning', async () => {
    const mockLogger = createLogger('engine')
    vi.mocked(mockLogger.warn).mockClear()

    writeSourceFile(testDir, 'common.json', { 'a': 'Alpha', 'b': 'Beta' })

    // Legacy adapter emits `key` only (no `id`)
    const adapter = createMockAdapter((texts) =>
      ({
        translations: texts.map((t) => ({ key: t.key, translatedValue: `[DE] ${t.value}` })),
        billedCharacters: 10,
      }) as unknown as TranslateBatchResult,
    )
    const emitter = createMockEmitter()
    const ctx = createCtx(testDir, adapter, emitter)
    const result = await runPipeline(ctx)

    // Fallback still joins both keys correctly
    expect(result.translated).toBe(2)
    const deCall = vi.mocked(emitter.emit).mock.calls.find((c) => c[1] === 'de')!
    const entries = deCall[0] as TranslatedEntry[]
    expect(entries.find((e) => e.key === 'a')!.translatedValue).toBe('[DE] Alpha')
    expect(entries.find((e) => e.key === 'b')!.translatedValue).toBe('[DE] Beta')

    // Exactly one deprecation warning for the whole run
    const deprecationWarnings = vi.mocked(mockLogger.warn).mock.calls.filter((c) =>
      String(c[0]).includes('joining by `key`'),
    )
    expect(deprecationWarnings).toHaveLength(1)
  })

  it('writes partial progress and source output, then skips locales after abort', async () => {
    writeSourceFile(testDir, 'common.json', { a: 'Alpha', b: 'Beta', c: 'Gamma' })
    const adapter = createMockAdapter()
    vi.mocked(adapter.translateBatch).mockImplementation(async (request) => ({
      translations: [{ id: request.texts[0]!.id, translatedValue: '[DE] Alpha' }],
      aborted: { reason: 'quota', message: 'daily quota exhausted' },
    }))
    const emitter = createMockEmitter()

    const result = await runPipeline(createCtx(testDir, adapter, emitter, {
      targetLocales: ['de', 'fr', 'es'],
    }))

    expect(result).toMatchObject({
      translated: 1,
      pending: 8,
      stopped: { reason: 'quota', message: 'daily quota exhausted', pending: 8 },
    })
    expect(adapter.translateBatch).toHaveBeenCalledOnce()
    expect(vi.mocked(emitter.emit).mock.calls.some(call => call[1] === 'de')).toBe(true)
    expect(vi.mocked(emitter.emit).mock.calls.some(call => call[1] === 'en')).toBe(true)
    expect(vi.mocked(emitter.emit).mock.calls.some(call => call[1] === 'fr')).toBe(false)
    const lock = TranslationLockSchema.parse(
      JSON.parse(readFileSync(join(testDir, '.lexaflow-lock.json'), 'utf-8')),
    )
    expect(Object.keys(lock.entries)).toEqual(['common::a::::'])
  })

  it('throws RunStoppedError with the partial result in CI mode', async () => {
    writeSourceFile(testDir, 'common.json', { a: 'Alpha', b: 'Beta' })
    const adapter = createMockAdapter()
    vi.mocked(adapter.translateBatch).mockResolvedValue({
      translations: [],
      aborted: { reason: 'budget', message: 'budget reached' },
    })

    const error = await runPipeline(createCtx(testDir, adapter), { ci: true })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(RunStoppedError)
    expect(error).toMatchObject({
      name: 'RunStoppedError',
      message: 'CI mode: run stopped (budget): budget reached; 0 translated, 2 pending',
      result: { translated: 0, pending: 2, stopped: { reason: 'budget' } },
    })
  })

  it('keeps the existing CI failure for a non-stopped run', async () => {
    writeSourceFile(testDir, 'common.json', { a: 'Alpha' })

    await expect(runPipeline(createCtx(testDir), { ci: true })).rejects.toThrow(
      'CI mode: 1 translations needed, 0 failed',
    )
  })

  it('maps adapter error ids to key and form metadata', async () => {
    writeSourceFile(testDir, 'common.json', {
      greeting: { '$female.$one': 'Hello' },
    })
    const adapter = createMockAdapter(texts => ({
      translations: [],
      errors: [{ id: texts[0]!.id, error: 'verification failed' }],
    }))

    const result = await runPipeline(createCtx(testDir, adapter))

    expect(result.errors).toEqual([{
      key: 'greeting',
      locale: 'de',
      error: 'verification failed',
      pluralForm: 'one',
      contextVariant: 'female',
    }])
  })

  it('aggregates usage per locale and keeps unknown costs null', async () => {
    writeSourceFile(testDir, 'common.json', { a: 'Alpha' })
    const adapter = createMockAdapter()
    vi.mocked(adapter.translateBatch).mockImplementation(async (request) => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })),
      usage: {
        requests: 2,
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: request.targetLocale === 'de' ? 3 : undefined,
        costUsd: request.targetLocale === 'de' ? 0.1 : null,
        paidEquivalentUsd: request.targetLocale === 'de' ? 0.2 : null,
        model: 'test-model',
      },
    }))

    const result = await runPipeline(createCtx(testDir, adapter, undefined, {
      targetLocales: ['de', 'fr'],
    }))

    expect(result.usage?.perLocale.de).toMatchObject({ requests: 2, inputTokens: 10 })
    expect(result.usage?.perLocale.fr.costUsd).toBeNull()
    expect(result.usage?.total).toEqual({
      requests: 4,
      inputTokens: 20,
      outputTokens: 8,
      cacheReadTokens: 3,
      costUsd: null,
      paidEquivalentUsd: null,
      model: 'test-model',
    })
  })

  it('passes the overridden budget with increasing list-price spend', async () => {
    writeSourceFile(testDir, 'common.json', { a: 'Alpha' })
    const adapter = createMockAdapter()
    vi.mocked(adapter.translateBatch).mockImplementation(async (request) => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })),
      usage: {
        requests: 1,
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0.1,
        paidEquivalentUsd: 0.25,
        model: 'test-model',
      },
    }))

    await runPipeline(createCtx(testDir, adapter, undefined, {
      targetLocales: ['de', 'fr'],
      translation: {
        concurrency: 3,
        retries: 3,
        failureMode: 'continue',
        maxCost: 9,
      },
    }), { maxCost: 2 })

    expect(vi.mocked(adapter.translateBatch).mock.calls.map(call => call[0].budget)).toEqual([
      { maxCostUsd: 2, spentUsd: 0 },
      { maxCostUsd: 2, spentUsd: 0.25 },
    ])
  })

  it('stops before requests when the whole-run estimate exceeds maxCost', async () => {
    writeSourceFile(testDir, 'common.json', { a: 'Alpha' })
    const adapter = createMockAdapter()
    adapter.estimate = vi.fn(async () => ({
      requests: 1,
      inputTokens: 10,
      outputTokens: 3,
      costUsd: 0.7,
      paidEquivalentUsd: 0.7,
      model: 'google/test-model',
    }))
    const emitter = createMockEmitter()

    const result = await runPipeline(createCtx(testDir, adapter, emitter, {
      targetLocales: ['de', 'fr'],
    }), { maxCost: 1 })

    expect(adapter.estimate).toHaveBeenCalledTimes(2)
    expect(adapter.translateBatch).not.toHaveBeenCalled()
    expect(emitter.emit).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      pending: 2,
      estimate: { total: { paidEquivalentUsd: 1.4 } },
      stopped: { reason: 'budget', pending: 2 },
    })
  })

  it('stops before requests when maxCost cannot be priced', async () => {
    writeSourceFile(testDir, 'common.json', { a: 'Alpha' })
    const adapter = createMockAdapter()
    adapter.estimate = vi.fn(async () => ({
      requests: 1,
      inputTokens: 10,
      outputTokens: 3,
      costUsd: null,
      paidEquivalentUsd: null,
      model: 'google/test-model',
    }))

    const result = await runPipeline(createCtx(testDir, adapter), { maxCost: 1 })

    expect(adapter.translateBatch).not.toHaveBeenCalled()
    expect(result.stopped).toEqual({
      reason: 'budget',
      message: 'Cannot enforce maxCost: no price data for google/test-model',
      pending: 1,
    })
  })

  it.each([false, true])('warns once and continues when a subscription run cannot be priced (dry: %s)', async (dry) => {
    writeSourceFile(testDir, 'common.json', { a: 'Alpha', b: 'Beta' })
    const adapter = createMockAdapter()
    adapter.estimate = vi.fn(async () => ({
      requests: 1,
      inputTokens: 10,
      outputTokens: 3,
      costUsd: 0,
      paidEquivalentUsd: null,
      model: 'claude-code/claude-future',
      billing: 'subscription' as const,
    }))
    const logger = createLogger('engine')
    vi.mocked(logger.warn).mockClear()

    const result = await runPipeline(createCtx(testDir, adapter, createMockEmitter(), {
      targetLocales: ['de', 'fr'],
    }), { dry, maxCost: 1 })

    expect(result.stopped).toBeUndefined()
    const notices = vi.mocked(logger.warn).mock.calls.filter(([message]) => String(message).includes('Cannot enforce maxCost'))
    expect(notices).toEqual([
      ['Cannot enforce maxCost: no price data for claude-code/claude-future; continuing (subscription run)'],
    ])
    if (!dry) expect(adapter.translateBatch).toHaveBeenCalled()
  })

  it('stops a dry run when its estimate exceeds maxCost', async () => {
    writeSourceFile(testDir, 'common.json', { a: 'Alpha' })
    const adapter = createMockAdapter()
    adapter.estimate = vi.fn(async () => ({
      requests: 1,
      inputTokens: 10,
      outputTokens: 3,
      costUsd: 1.4,
      paidEquivalentUsd: 1.4,
      model: 'google/test-model',
    }))

    const result = await runPipeline(createCtx(testDir, adapter), { dry: true, maxCost: 1 })

    expect(adapter.translateBatch).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      estimate: { total: { paidEquivalentUsd: 1.4 } },
      stopped: { reason: 'budget', message: 'Estimate $1.40 exceeds budget $1.00; nothing sent' },
    })
  })

  it('stops a dry run when its estimate has no price', async () => {
    writeSourceFile(testDir, 'common.json', { a: 'Alpha' })
    const adapter = createMockAdapter()
    adapter.estimate = vi.fn(async () => ({
      requests: 1,
      inputTokens: 10,
      outputTokens: 3,
      costUsd: null,
      paidEquivalentUsd: null,
      model: 'google/test-model',
    }))

    const result = await runPipeline(createCtx(testDir, adapter), { dry: true, maxCost: 1 })

    expect(adapter.translateBatch).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      estimate: { total: { paidEquivalentUsd: null } },
      stopped: {
        reason: 'budget',
        message: 'Cannot enforce maxCost: no price data for google/test-model',
      },
    })
  })

  it('dry run estimates each locale without requests or writes', async () => {
    writeSourceFile(testDir, 'common.json', { a: 'Alpha', raw: { $raw: true, $value: 'Raw' } })
    const adapter = createMockAdapter()
    adapter.estimate = vi.fn(async (request) => ({
      requests: 1,
      inputTokens: request.texts.length * 10,
      outputTokens: request.texts.length * 3,
      costUsd: 0.1,
      paidEquivalentUsd: 0.2,
      model: 'google/test-model',
    }))
    const emitter = createMockEmitter()

    const result = await runPipeline(createCtx(testDir, adapter, emitter, {
      targetLocales: ['de', 'fr'],
    }), { dry: true })

    expect(adapter.estimate).toHaveBeenCalledTimes(2)
    expect(vi.mocked(adapter.estimate).mock.calls.map(call => call[0].targetLocale)).toEqual(['de', 'fr'])
    expect(vi.mocked(adapter.estimate).mock.calls.every(call => call[0].texts.length === 1)).toBe(true)
    expect(adapter.translateBatch).not.toHaveBeenCalled()
    expect(emitter.emit).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      translated: 0,
      pending: 4,
      estimate: { total: { requests: 2, inputTokens: 20, paidEquivalentUsd: 0.4 } },
    })
  })
})

describe('engine: vue-i18n syntax in translated output', () => {
  beforeEach(() => {
    testDir = createTestDir()
  })

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true })
  })

  const source = {
    contact: "Schreib uns an support{'@'}example.com",
    welcome: "Willkommen bei @:{'product_name'}",
    height: 'Breite (@:unit.cm)',
    price: '{amount} @:unit.usd',
    product_name: 'Example App',
  }

  for (const emitter of [new VueI18nEmitter({ flatKeys: true }), new NuxtI18nEmitter({ flatKeys: true, namespaceMode: 'merge' })]) {
    it(`${emitter.name}: identity translation keeps literals and linked messages`, async () => {
      writeSourceFile(testDir, 'de.json', source)
      const adapter = createMockAdapter(texts => ({
        translations: texts.map(text => ({ id: text.id, translatedValue: text.value })),
      }))
      const ctx = createCtx(testDir, adapter, emitter, { sourceLocale: 'de', targetLocales: ['en'], interpolation: { prefix: '{', suffix: '}' } })

      const result = await runPipeline(ctx)

      expect(result.errors).toHaveLength(0)
      const output = JSON.parse(readFileSync(emitter.getOutputPath(join(testDir, 'output'), 'en', ''), 'utf-8')) as Record<string, string>
      expect(output).toEqual(source)
    })

    it(`${emitter.name}: sends the pipe plural form count`, async () => {
      writeSourceFile(testDir, 'de.json', {
        comments: 'Gabel | Gabeln',
        days: 'Keine |{count} Datei |{count} Dateien (gesamt)',
        literal: "A {'|'} B",
        save: 'Speichern',
      })
      const seen: TranslateBatchRequest['texts'] = []
      const adapter = createMockAdapter((texts) => {
        seen.push(...texts)
        return { translations: texts.map(text => ({ id: text.id, translatedValue: text.value })) }
      })
      const ctx = createCtx(testDir, adapter, emitter, { sourceLocale: 'de', targetLocales: ['pl'], interpolation: { prefix: '{', suffix: '}' } })

      await runPipeline(ctx)

      expect(Object.fromEntries(seen.map(text => [text.key, text.pipePluralForms]))).toEqual({
        comments: 2,
        days: 3,
        literal: 1,
        save: 1,
      })
    })
  }

  it('sends the target plural categories with output.pipePlurals cldr', async () => {
    writeSourceFile(testDir, 'de.json', {
      comments: 'Gabel | Gabeln',
      days: 'keine Räder | {count} Rad | {count} Räder',
      save: 'Speichern',
    })
    const seen: Array<TranslateBatchRequest['texts'][number] & { locale: string }> = []
    const adapter: TranslationAdapter = {
      ...createMockAdapter(),
      translateBatch: vi.fn(async (request: TranslateBatchRequest) => {
        seen.push(...request.texts.map(text => ({ ...text, locale: request.targetLocale })))
        return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }
      }),
    }
    const ctx = createCtx(testDir, adapter, new VueI18nEmitter(), {
      sourceLocale: 'de',
      targetLocales: ['pl', 'cs', 'en'],
      interpolation: { prefix: '{', suffix: '}' },
      output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false, pipePlurals: 'cldr', pluralForms: { cs: ['one', 'few', 'many', 'other'] } },
    })

    await runPipeline(ctx)

    const byLocale = (locale: string) => Object.fromEntries(seen
      .filter(text => text.locale === locale)
      .map(text => [text.key, [text.pipePluralForms, text.pipePluralCategories?.join(' | ')]]))
    expect(byLocale('pl')).toEqual({
      comments: [3, 'one | few | many'],
      days: [4, 'zero | one | few | many'],
      save: [1, undefined],
    })
    expect(byLocale('cs')).toEqual({
      comments: [4, 'one | few | many | other'],
      days: [5, 'zero | one | few | many | other'],
      save: [1, undefined],
    })
    expect(byLocale('en')).toEqual({
      comments: [2, 'one | other'],
      days: [3, 'zero | one | other'],
      save: [1, undefined],
    })
  })

  it('sends one form per decimal-only category with output.pluralDecimals cldr', async () => {
    writeSourceFile(testDir, 'de.json', { files: '{count} Datei | {count} Dateien' })
    const seen: Array<TranslateBatchRequest['texts'][number] & { locale: string }> = []
    const adapter: TranslationAdapter = {
      ...createMockAdapter(),
      translateBatch: vi.fn(async (request: TranslateBatchRequest) => {
        seen.push(...request.texts.map(text => ({ ...text, locale: request.targetLocale })))
        return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }
      }),
    }
    const ctx = createCtx(testDir, adapter, new VueI18nEmitter(), {
      sourceLocale: 'de',
      targetLocales: ['cs', 'pl', 'ru', 'sk', 'fr'],
      interpolation: { prefix: '{', suffix: '}' },
      output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false, pipePlurals: 'cldr', pluralDecimals: 'cldr' },
    })

    await runPipeline(ctx)

    expect(Object.fromEntries(seen.map(text => [text.locale, [text.pipePluralForms, text.pipePluralCategories?.join(' | ')]]))).toEqual({
      cs: [4, 'one | few | many | other'],
      pl: [4, 'one | few | many | other'],
      ru: [4, 'one | few | many | other'],
      sk: [4, 'one | few | many | other'],
      fr: [2, 'one | other'],
    })
  })

  it('marks a one-form source as a count message from a plural translation in a locale outside the run', async () => {
    writeSourceFile(testDir, 'de.json', { attachments: 'Anhänge: {total}', save: 'Speichern' })
    writeFileSync(join(testDir, 'output', 'en.json'), JSON.stringify({ attachments: 'Attachment: {total} | Attachments: {total}' }))
    const seen: TranslateBatchRequest['texts'] = []
    const adapter = createMockAdapter((texts) => {
      seen.push(...texts)
      return { translations: texts.map(text => ({ id: text.id, translatedValue: text.value })) }
    })
    const ctx = createCtx(testDir, adapter, new VueI18nEmitter(), {
      sourceLocale: 'de',
      targetLocales: ['en', 'cs'],
      interpolation: { prefix: '{', suffix: '}' },
      output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false, pipePlurals: 'cldr' },
    })

    await runPipeline(ctx, { locales: ['cs'] })

    expect(Object.fromEntries(seen.map(text => [text.key, text.countMessage ?? false]))).toEqual({ attachments: true, save: false })
  })

  it('keeps the source form count by default', async () => {
    writeSourceFile(testDir, 'de.json', { comments: 'Gabel | Gabeln' })
    const seen: TranslateBatchRequest['texts'] = []
    const adapter = createMockAdapter((texts) => {
      seen.push(...texts)
      return { translations: texts.map(text => ({ id: text.id, translatedValue: text.value })) }
    })

    await runPipeline(createCtx(testDir, adapter, new VueI18nEmitter(), { sourceLocale: 'de', targetLocales: ['pl'], interpolation: { prefix: '{', suffix: '}' } }))

    expect(seen[0]).toMatchObject({ pipePluralForms: 2 })
    expect(seen[0]).not.toHaveProperty('pipePluralCategories')
  })

  it('does not send a pipe plural form count without vue-i18n output', async () => {
    writeSourceFile(testDir, 'en.json', { comments: 'Crane | Cranes' })
    const seen: TranslateBatchRequest['texts'] = []
    const adapter = createMockAdapter((texts) => {
      seen.push(...texts)
      return { translations: texts.map(text => ({ id: text.id, translatedValue: text.value })) }
    })

    await runPipeline(createCtx(testDir, adapter))

    expect(seen).toHaveLength(1)
    expect(seen[0]).not.toHaveProperty('pipePluralForms')
  })
})
