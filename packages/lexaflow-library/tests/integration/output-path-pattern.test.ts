import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { createEngine } from '../../src/api/engine.js'
import { ConfigError } from '../../src/core/errors.js'
import { createHash } from 'node:crypto'
import { parseLock, serializeLock, emptyLock } from '../../src/lock/manager.js'
import { createGroupId } from '../../src/utils/identity.js'
import type { TranslationLock } from '../../src/lock/manager.js'
import type { LexaflowConfig } from '../../src/types/config.js'
import type { TranslateBatchRequest, TranslationAdapter } from '../../src/types/adapter.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

let dir: string

const sources = {
  '': { save: 'Speichern', title: 'Start' },
  'admin': { save: 'Speichern', orders: 'Aufträge' },
  shop: { cart: 'Warenkorb', checkout: 'Kasse' },
}

function write(path: string, content: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), content)
}

function read(path: string): unknown {
  return JSON.parse(readFileSync(join(dir, path), 'utf-8'))
}

function writeSources(): void {
  for (const [namespace, values] of Object.entries(sources)) {
    write(namespace === '' ? 'i18n/source/de.json5' : `i18n/source/${namespace}/de.json5`, JSON.stringify(values))
  }
}

const PRICE_PER_TEXT = 0.1

function mockAdapter(): TranslationAdapter {
  const usage = (request: TranslateBatchRequest) => ({
    requests: 1,
    inputTokens: request.texts.length * 10,
    outputTokens: request.texts.length * 5,
    costUsd: request.texts.length * PRICE_PER_TEXT,
    paidEquivalentUsd: request.texts.length * PRICE_PER_TEXT,
    model: 'test-model',
  })
  return {
    name: 'mock',
    translateBatch: vi.fn(async (request: TranslateBatchRequest) => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: `[${request.targetLocale}] ${text.value}` })),
      usage: usage(request),
    })),
    estimate: vi.fn(async (request: TranslateBatchRequest) => usage(request)),
    checkStatus: vi.fn(async () => ({ available: true })),
    validateConfig: vi.fn(),
  }
}

function config(adapter: TranslationAdapter, overrides: Partial<LexaflowConfig> = {}): Partial<LexaflowConfig> {
  return {
    sourceLocale: 'de',
    targetLocales: ['en'],
    sourceFiles: ['i18n/source/**/de.json5'],
    source: { path: 'i18n/source/{namespace}/{locale}.json5' },
    outputFormat: 'nuxt-i18n',
    outputDir: join(dir, 'i18n/locales'),
    lockFile: join(dir, 'i18n/lexaflow.lock.json'),
    interpolation: { prefix: '{', suffix: '}' },
    output: { namespaceMode: 'merge', path: '{outputDir}/{namespace}/{locale}.json', indent: 2, sortKeys: true, flatKeys: true },
    validation: {
      keyCollisions: true,
      crossFileCollisions: false,
      requiredSuffixes: [],
      orphanedKeys: 'ignore',
      dollarCheck: true,
      consistentInterpolation: true,
    },
    adapter,
    ...overrides,
  }
}

function lockFile(path = 'i18n/lexaflow.lock.json'): TranslationLock {
  return parseLock(readFileSync(join(dir, path), 'utf8'), path)
}

beforeEach(() => {
  dir = resolve(tmpdir(), `lexaflow-path-pattern-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  vi.spyOn(process, 'cwd').mockReturnValue(dir)
  writeSources()
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('output.path and source.path', () => {
  it('writes {outputDir}/{namespace}/{locale}.json for three namespaces including the root in one run', async () => {
    const adapter = mockAdapter()

    const result = await createEngine(config(adapter)).translate()

    expect(read('i18n/locales/en.json')).toEqual({ save: '[en] Speichern', title: '[en] Start' })
    expect(read('i18n/locales/admin/en.json')).toEqual({ orders: '[en] Aufträge', save: '[en] Speichern' })
    expect(read('i18n/locales/shop/en.json')).toEqual({ cart: '[en] Warenkorb', checkout: '[en] Kasse' })
    expect(read('i18n/locales/de.json')).toEqual(sources[''])
    expect(read('i18n/locales/admin/de.json')).toEqual({ orders: 'Aufträge', save: 'Speichern' })
    expect(read('i18n/locales/shop/de.json')).toEqual({ cart: 'Warenkorb', checkout: 'Kasse' })
    expect(existsSync(join(dir, 'i18n/locales/en'))).toBe(false)

    // One request with all namespaces, one usage summary for the whole run
    expect(adapter.translateBatch).toHaveBeenCalledTimes(1)
    expect(result.translated).toBe(6)
    expect(result.usage?.total).toMatchObject({ requests: 1, inputTokens: 60, outputTokens: 30 })
    expect(result.usage?.total.costUsd).toBeCloseTo(0.6)
  })

  it('applies --max-cost to the total of all namespaces', async () => {
    const adapter = mockAdapter()

    // Each namespace alone (2 texts, $0.20) fits; the run (6 texts, $0.60) does not
    const result = await createEngine(config(adapter)).translate({ maxCost: 0.5 })

    expect(adapter.translateBatch).not.toHaveBeenCalled()
    expect(result.stopped).toMatchObject({ reason: 'budget', pending: 6 })
    expect(result.estimate?.total.paidEquivalentUsd).toBeCloseTo(0.6)
  })

  it('keeps one shared lock with namespaced ids; a second run is a no-op', async () => {
    const adapter = mockAdapter()
    const engine = createEngine(config(adapter))
    await engine.translate()

    expect(Object.keys(lockFile().groups).sort()).toEqual([
      createGroupId('', ['save']),
      createGroupId('', ['title']),
      createGroupId('admin', ['orders']),
      createGroupId('admin', ['save']),
      createGroupId('shop', ['cart']),
      createGroupId('shop', ['checkout']),
    ])
    const before = readFileSync(join(dir, 'i18n/lexaflow.lock.json'), 'utf-8')

    vi.mocked(adapter.translateBatch).mockClear()
    const second = await engine.translate()
    expect(second.translated).toBe(0)
    expect(adapter.translateBatch).not.toHaveBeenCalled()
    expect(readFileSync(join(dir, 'i18n/lexaflow.lock.json'), 'utf-8')).toBe(before)
  })

  it('rejects source files that share a basename without source.path', async () => {
    const engine = createEngine(config(mockAdapter(), { source: undefined }))
    await expect(engine.translate({ dry: true })).rejects.toThrow(ConfigError)
    await expect(engine.translate({ dry: true })).rejects.toThrow('both map to namespace "de"')
  })

  it('rejects a source file that does not match source.path', async () => {
    write('i18n/source/a/b/de.json5', '{"x":"y"}')
    await expect(createEngine(config(mockAdapter())).translate({ dry: true })).rejects.toThrow('does not match source.path')
  })

  it('rejects the root namespace with the separate preset', async () => {
    const engine = createEngine(config(mockAdapter(), {
      output: { namespaceMode: 'separate', indent: 2, sortKeys: true, flatKeys: true },
    }))
    await expect(engine.translate()).rejects.toThrow('put the placeholder in its own path segment')
  })

  it('rejects colliding runtime leaves across namespaces in the merge preset', async () => {
    const adapter = mockAdapter()
    await expect(createEngine(config(adapter, {
      output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: true },
    })).translate()).rejects.toThrow(/collision/i)
    expect(adapter.translateBatch).not.toHaveBeenCalled()
  })

})

describe('carrying over locks from one config per namespace', () => {
  const oldLocks = { '': 'i18n/lexaflow/main.lock.json', 'admin': 'i18n/lexaflow/admin.lock.json', shop: 'i18n/lexaflow/shop.lock.json' }

  function writeOldSetup(): void {
    for (const [namespace, file] of Object.entries(oldLocks)) {
      const values = namespace === 'admin' ? sources.admin : namespace === 'shop' ? sources.shop : sources['']
      const lock = emptyLock()
      for (const [key, value] of Object.entries(values)) lock.groups[createGroupId('de', [key])] = {
        targets: { en: { inputHash: hash(value), valueHash: hash(`old ${value}`), origin: 'baseline' } },
      }
      write(file, serializeLock(lock))
      const output = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, `old ${value}`]))
      write(namespace === '' ? 'i18n/locales/en.json' : `i18n/locales/${namespace}/en.json`, JSON.stringify(output))
    }
  }

  it('remaps grouped namespaces without inventing current input hashes; explicit adopt accepts them', async () => {
    writeOldSetup()
    const engine = createEngine(config(mockAdapter()))
    const result = await engine.mergeLocks({ sources: Object.entries(oldLocks).map(([namespace, file]) => ({ file, namespace })) })
    expect(result).toMatchObject({ added: 6, unchanged: 0, conflicts: [], written: true })
    expect(lockFile().groups[createGroupId('shop', ['cart'])]?.targets.en).toEqual({ inputHash: hash('Warenkorb'), valueHash: hash('old Warenkorb'), origin: 'baseline' })
    expect((await engine.translate({ dry: true })).pending).toBe(6)
    expect((await engine.adopt({ locales: ['en'] })).locales[0]).toMatchObject({ adopted: 6 })
    expect((await engine.translate({ dry: true })).pending).toBe(0)
  })

  it('keeps whole human states and reports conflicts without overwriting', async () => {
    writeOldSetup()
    const incoming = emptyLock()
    incoming.groups[createGroupId('de', ['save'])] = { targets: { en: { inputHash: hash('Speichern'), valueHash: hash('Incoming'), origin: 'human' } } }
    write(oldLocks[''], serializeLock(incoming))
    const current = emptyLock()
    current.groups[createGroupId('', ['save'])] = { targets: { en: { inputHash: hash('Speichern'), valueHash: hash('Store'), origin: 'machine' } } }
    write('i18n/lexaflow.lock.json', serializeLock(current))
    const engine = createEngine(config(mockAdapter()))
    const result = await engine.mergeLocks({ sources: [{ file: oldLocks.shop, namespace: 'shop' }, { file: oldLocks[''], namespace: '' }] })
    expect(result).toMatchObject({ added: 2, unchanged: 0, conflicts: [JSON.stringify([createGroupId('', ['save']), 'en'])], written: true })
    expect(lockFile().groups[createGroupId('', ['save'])]?.targets.en?.valueHash).toBe(hash('Store'))
  })

  it('lock merge rejects a missing source lock and the own lock file', async () => {
    const engine = createEngine(config(mockAdapter()))
    await expect(engine.mergeLocks({ sources: [{ file: 'missing.lock.json', namespace: 'shop' }] })).rejects.toThrow(/read|persist/i)
    write('i18n/lexaflow.lock.json', serializeLock(emptyLock()))
    await expect(engine.mergeLocks({ sources: [{ file: 'i18n/lexaflow.lock.json', namespace: 'shop' }] })).rejects.toThrow(/alias|destination/i)
  })

  it('alternatively, adopt accepts the existing output as an unmarked baseline', async () => {
    writeOldSetup()
    const engine = createEngine(config(mockAdapter()))

    const result = await engine.adopt({ locales: ['en'] })

    expect(result.locales[0]).toMatchObject({ adopted: 6, handEdited: 0, missing: 0 })
    expect(Object.values(lockFile().groups).every(group => group.targets.en?.origin === 'baseline')).toBe(true)
    expect((await engine.translate({ dry: true })).pending).toBe(0)
  })
})
