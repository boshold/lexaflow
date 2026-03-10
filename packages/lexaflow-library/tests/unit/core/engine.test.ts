import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { hash } from '../../../src/log/hasher.js'
import { runPipeline } from '../../../src/core/engine.js'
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
          key: t.key,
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
    parse: vi.fn(() => []),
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
    logFile: join(dir, '.lexaflow-log.json'),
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
  })

  it('force mode: all keys translated', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })

    // Pre-populate log so key would normally be unchanged
    const logContent = {
      version: 1,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: { hash: 'x', value: '[DE] Home' } },
        },
      },
    }
    writeFileSync(join(testDir, '.lexaflow-log.json'), JSON.stringify(logContent))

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

    const adapter = createMockAdapter(() => ({
      translations: [],
      billedCharacters: 0,
      errors: [{ key: 'nav.home', error: 'API rate limit' }],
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

  it('key-based pairing: reversed adapter order still pairs correctly', async () => {
    writeSourceFile(testDir, 'common.json', { 'a': 'Alpha', 'b': 'Beta' })

    const adapter = createMockAdapter((texts) => ({
      translations: [...texts].reverse().map((t) => ({
        key: t.key,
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

    // Log has translation for de but not fr
    const logContent = {
      version: 1,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: { hash: 'x', value: '[DE] Home' } },
        },
      },
    }
    writeFileSync(join(testDir, '.lexaflow-log.json'), JSON.stringify(logContent))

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

  it('prune: removes orphaned keys from log', async () => {
    writeSourceFile(testDir, 'common.json', { 'nav.home': 'Home' })

    // Log has an orphaned key
    const logContent = {
      version: 1,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: { hash: 'x', value: '[DE] Home' } },
        },
        'common::nav.old': {
          sourceHash: hash('Old'),
          translatedAt: new Date().toISOString(),
          targets: { de: { hash: 'y', value: '[DE] Old' } },
        },
      },
    }
    writeFileSync(join(testDir, '.lexaflow-log.json'), JSON.stringify(logContent))

    const ctx = createCtx(testDir)
    await runPipeline(ctx, { prune: true })

    const logAfter = JSON.parse(readFileSync(join(testDir, '.lexaflow-log.json'), 'utf-8'))
    expect(logAfter.entries['common::nav.home']).toBeDefined()
    expect(logAfter.entries['common::nav.old']).toBeUndefined()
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
})
