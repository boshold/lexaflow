import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { hash } from '../../../src/lock/hasher.js'
import { createEngine } from '../../../src/api/engine.js'
import { ConfigError } from '../../../src/core/errors.js'
import type { LexaflowConfig } from '../../../src/types/config.js'
import type { TranslationAdapter } from '../../../src/types/adapter.js'

let testDir: string

function setup(): string {
  const dir = resolve(tmpdir(), `lexaflow-api-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'output'), { recursive: true })
  return dir
}

function writeSource(dir: string, name: string, content: Record<string, unknown>) {
  writeFileSync(join(dir, 'src', name), JSON.stringify(content, null, 2))
}

function mockAdapter(): TranslationAdapter {
  return {
    name: 'mock',
    translateBatch: vi.fn(async (req) => ({
      translations: req.texts.map((t) => ({
        key: t.key,
        translatedValue: `[DE] ${t.value}`,
      })),
    })),
    checkStatus: vi.fn(async () => ({ available: true })),
    validateConfig: vi.fn(),
  }
}

function baseConfig(dir: string, adapter?: TranslationAdapter): Partial<LexaflowConfig> {
  return {
    sourceLocale: 'en',
    targetLocales: ['de'],
    sourceFiles: ['src/**/*.json'],
    outputFormat: 'vue-i18n',
    outputDir: join(dir, 'output'),
    lockFile: join(dir, '.lexaflow-lock.json'),
    adapter: adapter ?? mockAdapter(),
  }
}

describe('createEngine', () => {
  beforeEach(() => {
    testDir = setup()
    vi.spyOn(process, 'cwd').mockReturnValue(testDir)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(testDir, { recursive: true, force: true })
  })

  it('returns engine with all methods', () => {
    const engine = createEngine(baseConfig(testDir))
    expect(engine.translate).toBeTypeOf('function')
    expect(engine.validate).toBeTypeOf('function')
    expect(engine.status).toBeTypeOf('function')
    expect(engine.adopt).toBeTypeOf('function')
    expect(engine.watch).toBeTypeOf('function')
    expect(engine.stopWatch).toBeTypeOf('function')
  })

  it('throws ConfigError synchronously for invalid config', () => {
    expect(() => createEngine({ adapter: 'deepl' })).toThrowError(ConfigError)
  })

  it('resolves environment references in adapter config', () => {
    process.env.TEST_DEEPL_KEY = 'secret-key'
    expect(() => createEngine({
      ...baseConfig(testDir),
      adapter: 'deepl',
      deepl: { apiKey: '$TEST_DEEPL_KEY' },
    })).not.toThrow()
    delete process.env.TEST_DEEPL_KEY
  })

  it('translate delegates to orchestrator', async () => {
    writeSource(testDir, 'common.json', { 'nav.home': 'Home' })
    const adapter = mockAdapter()
    const engine = createEngine(baseConfig(testDir, adapter))
    const result = await engine.translate()

    expect(result.translated).toBe(1)
    expect(result.errors).toHaveLength(0)
    expect(adapter.translateBatch).toHaveBeenCalled()
  })

  it('validate returns ValidationResult', async () => {
    writeSource(testDir, 'common.json', { 'nav.home': 'Home', 'nav.about': 'About' })
    const engine = createEngine(baseConfig(testDir))
    const result = await engine.validate()

    expect(result.isValid).toBe(true)
    expect(result.errors).toHaveLength(0)
  })

  it('validate detects orphaned keys from lock', async () => {
    writeSource(testDir, 'common.json', { 'nav.home': 'Home' })

    // Lock has an orphaned key
    const lock = {
      version: 2,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: 'h1' },
        },
        'common::nav.old': {
          sourceHash: hash('Old'),
          translatedAt: new Date().toISOString(),
          targets: { de: 'h1' },
        },
      },
    }
    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify(lock))

    const engine = createEngine({
      ...baseConfig(testDir),
      validation: {
        keyCollisions: true,
        crossFileCollisions: true,
        requiredSuffixes: [],
        orphanedKeys: 'warn',
        dollarCheck: true,
        consistentInterpolation: true,
      },
    })
    const result = await engine.validate()

    expect(result.warnings).toContainEqual(
      expect.objectContaining({ rule: 'orphanedKeys', key: 'common::nav.old::::' }),
    )
  })

  it('status computes coverage stats', async () => {
    writeSource(testDir, 'common.json', { 'nav.home': 'Home', 'nav.about': 'About' })

    // Pre-populate lock with one translated key
    const lock = {
      version: 2,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('Startseite') },
        },
      },
    }
    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify(lock))

    // Write matching output file (vue-i18n merge mode: output/<locale>.json)
    mkdirSync(join(testDir, 'output'), { recursive: true })
    writeFileSync(join(testDir, 'output', 'de.json'), JSON.stringify({ nav: { home: 'Startseite' } }))

    const engine = createEngine(baseConfig(testDir))
    const result = await engine.status()

    expect(result.totalKeys).toBe(2)
    expect(result.locales).toHaveLength(1)
    expect(result.locales[0]!.locale).toBe('de')
    expect(result.locales[0]!.translated).toBe(1)
    expect(result.locales[0]!.missing).toBe(1)
    expect(result.locales[0]!.drifted).toBe(0)
    expect(result.locales[0]!.coverage).toBe(50)
  })

  it('status detects drifted output', async () => {
    writeSource(testDir, 'common.json', { 'nav.home': 'Home' })

    const lock = {
      version: 2,
      generatedAt: new Date().toISOString(),
      entries: {
        'common::nav.home': {
          sourceHash: hash('Home'),
          translatedAt: new Date().toISOString(),
          targets: { de: hash('Startseite') },
        },
      },
    }
    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify(lock))

    // Write drifted output (manually edited)
    mkdirSync(join(testDir, 'output'), { recursive: true })
    writeFileSync(join(testDir, 'output', 'de.json'), JSON.stringify({ nav: { home: 'Manually edited' } }))

    const engine = createEngine(baseConfig(testDir))
    const result = await engine.status()

    expect(result.locales[0]!.drifted).toBe(1)
    expect(result.locales[0]!.translated).toBe(0)
  })

  it('config overrides applied', () => {
    const engine = createEngine({
      ...baseConfig(testDir),
      sourceLocale: 'fr',
      targetLocales: ['en', 'de'],
    })
    // Engine created without error — config merged
    expect(engine).toBeDefined()
  })

  it('watch starts and stopWatch stops it', async () => {
    const engine = createEngine(baseConfig(testDir))
    const watchPromise = engine.watch()
    // stopWatch should resolve the watch promise
    engine.stopWatch()
    await expect(watchPromise).resolves.toBeUndefined()
  })

  it('stopWatch is safe to call when not watching', () => {
    const engine = createEngine(baseConfig(testDir))
    expect(() => engine.stopWatch()).not.toThrow()
  })
})

describe('public exports', () => {
  it('createEngine accessible from package index', async () => {
    const mod = await import('../../../src/index.js')
    expect(mod.createEngine).toBeTypeOf('function')
    expect(mod.defineConfig).toBeTypeOf('function')
  })
})

describe('engine.adopt', () => {
  const source = { nav: { home: 'Startseite', about: 'Über uns' }, save: 'Speichern' }
  const existingDe = '{\n  "nav": {\n    "home": "Home page"\n  },\n  "save": "Save it"\n}\n'

  beforeEach(() => {
    testDir = setup()
    vi.spyOn(process, 'cwd').mockReturnValue(testDir)
    writeSource(testDir, 'common.json', source)
    writeFileSync(join(testDir, 'output', 'de.json'), existingDe)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(testDir, { recursive: true, force: true })
  })

  function config(adapter?: TranslationAdapter): Partial<LexaflowConfig> {
    return { ...baseConfig(testDir, adapter), sourceLocale: 'de', targetLocales: ['en'] }
  }

  function writeEn(values: Record<string, unknown>) {
    writeFileSync(join(testDir, 'output', 'en.json'), JSON.stringify(values, null, 2) + '\n')
  }

  it('adopts existing output so that only absent keys are pending', async () => {
    writeEn({ nav: { home: 'Home' }, save: 'Save' })
    const engine = createEngine(config())

    const result = await engine.adopt({ locales: ['en'] })

    expect(result).toEqual({
      locales: [{ locale: 'en', adopted: 2, unchanged: 0, missing: 1 }],
      cleared: 0,
      written: true,
    })
    const dry = await engine.translate({ locales: ['en'], dry: true })
    expect(dry.pending).toBe(1)
  })

  it('writes only the lock file', async () => {
    const en = '{\n  "save": "Save"\n}\n'
    writeFileSync(join(testDir, 'output', 'en.json'), en)

    await createEngine(config()).adopt({ locales: ['en'] })

    expect(readdirSync(join(testDir, 'output')).sort()).toEqual(['de.json', 'en.json'])
    expect(readFileSync(join(testDir, 'output', 'en.json'), 'utf-8')).toBe(en)
    expect(readFileSync(join(testDir, 'output', 'de.json'), 'utf-8')).toBe(existingDe)
    expect(existsSync(join(testDir, '.lexaflow-lock.json'))).toBe(true)
  })

  it('writes nothing with dry', async () => {
    writeEn({ save: 'Save' })

    const result = await createEngine(config()).adopt({ locales: ['en'], dry: true })

    expect(result.locales[0]).toMatchObject({ adopted: 1, missing: 2 })
    expect(result.written).toBe(false)
    expect(existsSync(join(testDir, '.lexaflow-lock.json'))).toBe(false)
  })

  it('keeps hand edits and gap-fills missing keys on the next translate', async () => {
    writeEn({ nav: { home: 'Home' }, save: 'Save' })
    const adapter = mockAdapter()
    const engine = createEngine(config(adapter))
    await engine.adopt({ locales: ['en'] })
    await engine.translate({ locales: ['en'] })

    writeEn({ nav: { home: 'Home', about: '[DE] Über uns' }, save: 'Save now' })
    const second = await engine.adopt({ locales: ['en'] })
    expect(second.locales[0]).toEqual({ locale: 'en', adopted: 1, unchanged: 2, missing: 0 })

    vi.mocked(adapter.translateBatch).mockClear()
    const result = await engine.translate({ locales: ['en'] })
    expect(result.translated).toBe(0)
    expect(adapter.translateBatch).not.toHaveBeenCalled()
    const en = JSON.parse(readFileSync(join(testDir, 'output', 'en.json'), 'utf-8')) as unknown
    expect(en).toEqual({ nav: { home: 'Home', about: '[DE] Über uns' }, save: 'Save now' })
  })

  it('rejects the source locale', async () => {
    await expect(createEngine(config()).adopt({ locales: ['de'] })).rejects.toThrow('source locale')
  })
})
