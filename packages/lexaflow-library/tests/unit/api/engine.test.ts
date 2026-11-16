import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { VueI18nEmitter } from '../../../src/emitters/vue-i18n.js'
import { tmpdir } from 'node:os'
import { hash } from '../../../src/lock/hasher.js'
import { createEngine } from '../../../src/api/engine.js'
import { ConfigError, LockFileError, UsageError } from '../../../src/core/errors.js'
import { TranslationLockSchema } from '../../../src/lock/schema.js'
import type { TranslationLock } from '../../../src/lock/manager.js'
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

  it('status limits the report to --locales and rejects unknown locales', async () => {
    writeSource(testDir, 'common.json', { 'nav.home': 'Home' })
    const engine = createEngine({ ...baseConfig(testDir), targetLocales: ['de', 'fr', 'it'] })

    expect((await engine.status({ locales: ['fr', 'de'] })).locales.map(locale => locale.locale)).toEqual(['fr', 'de'])
    expect((await engine.status()).locales).toHaveLength(3)
    await expect(engine.status({ locales: ['es'] })).rejects.toThrow('status: not a target locale: es')
  })

  it('defaults to the ai adapter and builds it only when something is pending', async () => {
    writeSource(testDir, 'common.json', { 'nav.home': 'Home' })
    const { adapter: _adapter, ...withoutAdapter } = baseConfig(testDir)
    // no provider selected: building the adapter would throw AI_PROVIDER_UNRESOLVED
    const engine = createEngine({ ...withoutAdapter, ai: {} })

    await expect(engine.translate({ keys: 'nothing.*' })).resolves.toMatchObject({ translated: 0, failed: 0 })
    await expect(engine.translate({ check: true })).resolves.toMatchObject({ pending: 1 })
    await expect(engine.translate()).rejects.toThrow(/^AI_PROVIDER_UNRESOLVED/)
  })

  it('qa checks every namespace offline, without a provider, and filters by locale and key', async () => {
    writeSource(testDir, 'common.json', { greeting: 'Hello {name}', save: 'Save' })
    writeSource(testDir, 'admin.json', { orders: { title: 'Invoice list' } })
    const { adapter: _adapter, ...withoutAdapter } = baseConfig(testDir)
    const config: Partial<LexaflowConfig> = {
      ...withoutAdapter,
      adapter: 'ai',
      ai: { glossary: { de: { Invoice: 'Rechnung' } } },
      output: { namespaceMode: 'separate', indent: 2, sortKeys: true, flatKeys: false },
      targetLocales: ['de', 'fr'],
      interpolation: { prefix: '{', suffix: '}' },
    }
    const emitter = new VueI18nEmitter({ namespaceMode: 'separate' })
    const write = (locale: string, namespace: string, values: Record<string, string>) => {
      const path = emitter.getOutputPath(join(testDir, 'output'), locale, namespace)
      mkdirSync(dirname(path), { recursive: true })
      const entries = Object.entries(values).map(([key, value]) => ({ key, baseKey: key, namespace, value: '', translatedValue: value, targetLocale: locale }))
      writeFileSync(path, emitter.emit(entries, locale, namespace))
    }
    write('de', 'common', { greeting: 'Hallo', save: 'Speichern' })
    write('de', 'admin', { 'orders.title': 'Faktura-Liste' })
    write('fr', 'common', { greeting: 'Bonjour {name}' })

    const engine = createEngine(config)
    const result = await engine.qa()
    expect(result.findings.map(finding => [finding.locale, finding.namespace, finding.key, finding.check])).toEqual([
      ['de', 'admin', 'orders.title', 'glossary'],
      ['de', 'common', 'greeting', 'placeholders'],
    ])
    expect(result).toMatchObject({ errors: 1, warnings: 1, checked: { de: 3, fr: 1 }, missing: { de: 0, fr: 2 } })

    expect((await engine.qa({ locales: ['de'], keys: 'orders.*' })).findings.map(finding => finding.key)).toEqual(['orders.title'])
    await expect(engine.qa({ locales: ['es'] })).rejects.toThrow('qa: not a target locale: es')
  })

  it('qa treats a key as a count message when one locale has a hand-written plural', async () => {
    writeSource(testDir, 'common.json', { attachments: 'Anhänge: {total}', notes: 'Notizen: {total}' })
    const { adapter: _adapter, ...withoutAdapter } = baseConfig(testDir)
    const config: Partial<LexaflowConfig> = {
      ...withoutAdapter,
      sourceLocale: 'de',
      targetLocales: ['en', 'cs', 'sk'],
      adapter: 'ai',
      ai: {},
      output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false, pipePlurals: 'cldr' },
      interpolation: { prefix: '{', suffix: '}' },
      qa: { severity: { leftover: 'off' } },
    }
    const emitter = new VueI18nEmitter({ namespaceMode: 'merge' })
    const write = (locale: string, values: Record<string, string>) => {
      const entries = Object.entries(values).map(([key, value]) => ({ key, baseKey: key, namespace: 'common', value: '', translatedValue: value, targetLocale: locale }))
      writeFileSync(emitter.getOutputPath(join(testDir, 'output'), locale, 'common'), emitter.emit(entries, locale, 'common'))
    }
    write('en', { attachments: 'Attachment: {total} | Attachments: {total}', notes: 'Notes: {total}' })
    write('cs', { attachments: 'Přílohy: {total}', notes: 'Poznámka: {total} | Poznámky: {total}' })
    write('sk', { attachments: 'Príloha: {total} | Prílohy: {total}', notes: 'Poznámky: {total}' })

    const result = await createEngine(config).qa()

    expect(result.findings.map(finding => [finding.locale, finding.key, finding.message])).toEqual([
      ['cs', 'notes', 'expected 1 plural form(s), got 2'],
      ['sk', 'attachments', 'expected 1 or 3 plural form(s) (one | few | other), got 2'],
    ])
  })

  it('suggestGlossary validates its options and drafts entries from the config glossary', async () => {
    writeSource(testDir, 'common.json', { title: 'Invoice' })
    const adapter: TranslationAdapter = {
      name: 'mock',
      translateBatch: vi.fn(async request => ({
        translations: request.texts.map(text => ({ id: text.id, translatedValue: `[${request.targetLocale}] ${text.value}` })),
      })),
      checkStatus: vi.fn(async () => ({ available: true })),
      validateConfig: vi.fn(),
    }
    const engine = createEngine({
      ...baseConfig(testDir, adapter),
      targetLocales: ['de', 'fr'],
      ai: { glossary: { de: { Invoice: 'Rechnung' } } },
    })

    await expect(engine.suggestGlossary({ locales: [] })).rejects.toThrow('at least one locale is required')
    await expect(engine.suggestGlossary({ locales: ['en'] })).rejects.toThrow('"en" is the source locale')
    await expect(engine.suggestGlossary({ locales: ['fr'], fromGlossary: 'es' })).rejects.toThrow('ai.glossary has no entries for "es"')

    const result = await engine.suggestGlossary({ locales: ['fr'], fromGlossary: 'de' })
    expect(result.glossary).toEqual({ fr: { Invoice: '[fr] Invoice' } })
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
      locales: [{ locale: 'en', adopted: 2, handEdited: 0, unchanged: 0, missing: 1 }],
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
    expect(second.locales[0]).toEqual({ locale: 'en', adopted: 1, handEdited: 1, unchanged: 2, missing: 0 })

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

  it('reports usage errors as UsageError', async () => {
    const engine = createEngine(config())
    await expect(engine.adopt({ locales: ['de'] })).rejects.toBeInstanceOf(UsageError)
    await expect(engine.adopt({ locales: [] })).rejects.toBeInstanceOf(UsageError)
  })

  it('translate --force keeps hand edits accepted with adopt, unless includeAdopted is set', async () => {
    writeEn({ nav: { home: 'Home', about: 'About us' }, save: 'Save' })
    const adapter = mockAdapter()
    const engine = createEngine(config(adapter))
    await engine.adopt({ locales: ['en'] })

    writeEn({ nav: { home: 'Home', about: 'About us' }, save: 'Save now' })
    const edit = await engine.adopt({ locales: ['en'] })
    expect(edit.locales[0]).toMatchObject({ adopted: 1, handEdited: 1 })
    expect(lockFile().entries['common::save::::']!.adopted).toEqual(['en'])

    const forced = await engine.translate({ locales: ['en'], force: true })
    expect(forced.translated).toBe(2)
    const sent = vi.mocked(adapter.translateBatch).mock.calls[0]![0].texts.map(text => text.key)
    expect(sent.sort()).toEqual(['nav.about', 'nav.home'])
    expect(readEn()).toMatchObject({ save: 'Save now' })
    expect(lockFile().entries['common::save::::']!.adopted).toEqual(['en'])

    vi.mocked(adapter.translateBatch).mockClear()
    const included = await engine.translate({ locales: ['en'], force: true, includeAdopted: true, keys: 'save' })
    expect(included.translated).toBe(1)
    expect(readEn()).toMatchObject({ save: '[DE] Speichern' })
    expect(lockFile().entries['common::save::::']!.adopted).toBeUndefined()
  })

  it('does not keep a stale hand edit after the source changed', async () => {
    writeEn({ nav: { home: 'Home', about: 'About us' }, save: 'Save' })
    writeFileSync(join(testDir, 'output', 'fr.json'), JSON.stringify({ nav: { home: 'Accueil', about: 'À propos' }, save: 'Enregistrer' }))
    const adapter = mockAdapter()
    const engine = createEngine({ ...config(adapter), targetLocales: ['en', 'fr'] })
    await engine.adopt({ locales: ['en', 'fr'] })
    writeEn({ nav: { home: 'Home', about: 'About us' }, save: 'Save now' })
    await engine.adopt({ locales: ['en'] })
    expect(lockFile().entries['common::save::::']!.adopted).toEqual(['en'])

    writeSource(testDir, 'common.json', { ...source, save: 'Jetzt speichern' })
    await engine.translate({ locales: ['fr'] })
    const afterFr = lockFile().entries['common::save::::']!
    expect(afterFr.adopted).toBeUndefined()
    expect(Object.keys(afterFr.targets)).toEqual(['fr'])

    vi.mocked(adapter.translateBatch).mockClear()
    await engine.translate({ locales: ['en'], force: true })
    const sent = vi.mocked(adapter.translateBatch).mock.calls[0]![0].texts.map(text => text.key)
    expect(sent).toContain('save')
    expect(readEn()).toMatchObject({ save: '[DE] Jetzt speichern' })
  })

  it('marks a hand edit adopted onto a migrated v3 lock', async () => {
    writeEn({ save: 'Save it' })
    writeFileSync(join(testDir, '.lexaflow-lock.json'), JSON.stringify({
      version: 3,
      generatedAt: '2026-01-01T00:00:00.000Z',
      entries: {
        'common::save::::': { sourceHash: hash('Speichern'), translatedAt: '2026-01-01T00:00:00.000Z', targets: { en: hash('Save') } },
      },
    }))

    const result = await createEngine(config()).adopt({ locales: ['en'] })

    expect(result.locales[0]).toMatchObject({ adopted: 1, handEdited: 1 })
    expect(lockFile()).toEqual({
      version: 7,
      entries: { 'common::save::::': { sourceHash: hash('Speichern'), targets: { en: hash('Save it') }, adopted: ['en'] } },
    })
  })

  it('does not mark a baseline adopt, so translate --force retranslates everything', async () => {
    writeEn({ nav: { home: 'Home', about: 'About us' }, save: 'Save' })
    const adapter = mockAdapter()
    const engine = createEngine(config(adapter))
    await engine.adopt({ locales: ['en'] })
    expect(readFileSync(join(testDir, '.lexaflow-lock.json'), 'utf-8')).not.toContain('adopted')

    const forced = await engine.translate({ locales: ['en'], force: true })
    expect(forced.translated).toBe(3)
  })

  it('leaves the lock file untouched when nothing changed', async () => {
    writeEn({ nav: { home: 'Home' }, save: 'Save' })
    const engine = createEngine(config())
    await engine.adopt({ locales: ['en'] })
    const lockPath = join(testDir, '.lexaflow-lock.json')
    const before = readFileSync(lockPath, 'utf-8')
    const mtime = statSync(lockPath).mtimeMs

    const again = await engine.adopt({ locales: ['en'] })
    await engine.translate({ locales: ['en'], keys: 'no.match' })

    expect(again.written).toBe(false)
    expect(readFileSync(lockPath, 'utf-8')).toBe(before)
    expect(statSync(lockPath).mtimeMs).toBe(mtime)
  })

  it('fails on a lock with merge conflict markers instead of treating it as empty', async () => {
    writeEn({ save: 'Save' })
    const lockPath = join(testDir, '.lexaflow-lock.json')
    writeFileSync(lockPath, '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> other\n')
    const engine = createEngine(config())

    await expect(engine.adopt({ locales: ['en'] })).rejects.toThrow(LockFileError)
    await expect(engine.adopt({ locales: ['en'] })).rejects.toThrow(lockPath)
    await expect(engine.translate({ locales: ['en'], dry: true })).rejects.toThrow(LockFileError)
    expect(readFileSync(lockPath, 'utf-8')).toContain('<<<<<<<')
  })

  it('starts from an empty lock with resetLock', async () => {
    writeEn({ save: 'Save' })
    const lockPath = join(testDir, '.lexaflow-lock.json')
    writeFileSync(lockPath, 'not json')

    const result = await createEngine(config()).adopt({ locales: ['en'], resetLock: true })

    expect(result.written).toBe(true)
    expect(result.locales[0]).toMatchObject({ adopted: 1, handEdited: 0 })
    expect(lockFile().entries['common::save::::']).toEqual({ sourceHash: hash('Speichern'), targets: { en: hash('Save') } })
  })

  it('reads a v3 lock (0.2.0) and rewrites it as v7', async () => {
    writeEn({ nav: { home: 'Home', about: 'About us' }, save: 'Save' })
    const lockPath = join(testDir, '.lexaflow-lock.json')
    const v3Entry = (value: string, en: string) => ({ sourceHash: hash(value), translatedAt: '2026-01-01T00:00:00.000Z', targets: { en: hash(en) } })
    writeFileSync(lockPath, JSON.stringify({
      version: 3,
      generatedAt: '2026-01-01T00:00:00.000Z',
      entries: {
        'common::nav.home::::': v3Entry('Startseite', 'Home'),
        'common::nav.about::::': v3Entry('Über uns', 'About us'),
        'common::save::::': v3Entry('Speichern', 'Save'),
      },
    }, null, 2))
    const adapter = mockAdapter()

    const result = await createEngine(config(adapter)).translate({ locales: ['en'] })

    expect(result.translated).toBe(0)
    expect(adapter.translateBatch).not.toHaveBeenCalled()
    const raw = readFileSync(lockPath, 'utf-8')
    expect(raw).not.toContain('generatedAt')
    expect(raw).not.toContain('translatedAt')
    expect(lockFile()).toEqual({
      version: 7,
      entries: {
        'common::nav.about::::': { sourceHash: hash('Über uns'), targets: { en: hash('About us') } },
        'common::nav.home::::': { sourceHash: hash('Startseite'), targets: { en: hash('Home') } },
        'common::save::::': { sourceHash: hash('Speichern'), targets: { en: hash('Save') } },
      },
    })
  })

  function readEn(): unknown {
    return JSON.parse(readFileSync(join(testDir, 'output', 'en.json'), 'utf-8'))
  }

  function lockFile(): TranslationLock {
    return TranslationLockSchema.parse(JSON.parse(readFileSync(join(testDir, '.lexaflow-lock.json'), 'utf-8')))
  }
})

describe('engine.adopt plural expansion', () => {
  beforeEach(() => {
    testDir = setup()
    vi.spyOn(process, 'cwd').mockReturnValue(testDir)
    writeSource(testDir, 'common.json', { items: { $one: 'Ein Artikel', $other: '{{count}} Artikel' } })
    writeFileSync(join(testDir, 'output', 'pl.json'), JSON.stringify({ items_one: 'Jeden', items_other: '{{count}} artykułów' }))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(testDir, { recursive: true, force: true })
  })

  function config(adapter: TranslationAdapter | string): Partial<LexaflowConfig> {
    return {
      ...baseConfig(testDir),
      adapter,
      sourceLocale: 'de',
      targetLocales: ['pl'],
      outputFormat: 'i18next',
      interpolation: { prefix: '{{', suffix: '}}' },
    }
  }

  it('does not expand plural forms for an adapter without pluralGeneration, like translate', async () => {
    const adapter = mockAdapter()
    const engine = createEngine(config(adapter))

    const result = await engine.adopt({ locales: ['pl'] })
    expect(result.locales[0]).toMatchObject({ adopted: 2, missing: 0 })
    const dry = await engine.translate({ locales: ['pl'], dry: true })
    expect(dry.pending).toBe(0)
  })

  it('expands plural forms for an adapter with pluralGeneration, like translate', async () => {
    const adapter: TranslationAdapter = { ...mockAdapter(), capabilities: { pluralGeneration: true } }
    const engine = createEngine(config(adapter))

    const result = await engine.adopt({ locales: ['pl'] })
    expect(result.locales[0]).toMatchObject({ adopted: 2, missing: 2 })
    const dry = await engine.translate({ locales: ['pl'], dry: true })
    expect(dry.pending).toBe(2)
  })

  it('decides from the configured adapter name without building it', async () => {
    const ai = await createEngine({ ...config('ai'), ai: { provider: 'anthropic' } }).adopt({ locales: ['pl'], dry: true })
    expect(ai.locales[0]).toMatchObject({ missing: 2 })
    const deepl = await createEngine({ ...config('deepl'), deepl: { apiKey: 'unused' } }).adopt({ locales: ['pl'], dry: true })
    expect(deepl.locales[0]).toMatchObject({ missing: 0 })
  })
})
