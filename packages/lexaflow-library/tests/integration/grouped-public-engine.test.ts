import { promises as fs } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createEngine, createGroupId, createLoadedEngine, emptyLock, importRuntimeCatalog, loadLexaflowConfigWithSources, LOCK_VERSION, LexaflowConfigSchema, parseGroupId, parseLock, serializeLock, mergeGroupedGitArtifacts, type LexaflowConfig, type TranslationAdapter } from '../../src/index.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { runReview } from '../../src/core/review.js'
import { getProviderDefinition } from '../../src/adapters/index.js'

const directories: string[] = []
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }) })
async function fixture(source: unknown = { hello: 'Hello', menu: ['First', 'Second'] }) {
  const cwd = await mkdtemp(resolve('.grouped-public-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify(source))
  const adapter: TranslationAdapter = {
    name: 'opaque-provider', validateConfig: vi.fn(), checkStatus: vi.fn(async () => ({ available: true })),
    translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) })),
    review: vi.fn<NonNullable<TranslationAdapter['review']>>(async request => ({ corrections: [], confirmedIds: request.texts.map(text => text.id), failed: 0, dropped: 0, notSent: 0 })),
  }
  const config: Partial<LexaflowConfig> = { sourceLocale: 'en', sourceFiles: ['source.json'], targetLocales: ['de', 'fr'], outputDir: 'out', outputFormat: 'vue-i18n', adapter }
  const engine = createEngine(config, { cwd })
  const read = async (file: string) => z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(join(cwd, file), 'utf8')))
  const lock = async () => parseLock(await readFile(join(cwd, '.lexaflow-lock.json'), 'utf8'), '.lexaflow-lock.json')
  return { cwd, config, engine, adapter, read, lock }
}

describe('grouped public engine activation', () => {
  it('compares the same catalog equally often for one or many human edits', async () => {
    const source = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`key${index}`, `Source ${index}`]))
    const f = await fixture(source)
    const engine = createEngine({ ...f.config, targetLocales: ['de'], handWrittenLocales: ['de'] }, { cwd: f.cwd })
    await engine.translate()
    const file = join(f.cwd, 'out/de.json')
    const translated = await f.read('out/de.json')
    const reads = vi.spyOn(fs, 'readFile')
    async function accept(edits: Record<string, unknown>) {
      await writeFile(file, JSON.stringify(edits))
      reads.mockClear()
      expect(await engine.translate()).toMatchObject({ translated: 0, pending: 0, failed: 0 })
      return reads.mock.calls.filter(([path]) => path === file).length
    }
    const one = await accept({ ...translated, key0: 'First edit' })
    const many = await accept(Object.fromEntries(Object.keys(source).map(key => [key, `Edited ${key}`])))
    expect(one).toBeGreaterThan(0)
    expect(many).toBe(one)
    expect(Object.values((await f.lock()).groups).map(group => group.targets.de?.origin)).toEqual(Array(16).fill('human'))
  })

  it('runs translate/status/QA/adopt/review/rerun on one v8 state with arrays and source emission', async () => {
    const f = await fixture()
    expect(await f.engine.translate({ locales: ['de'] })).toMatchObject({ translated: 3, failed: 0, sourceFilesWritten: 1 })
    expect(await f.read('out/de.json')).toEqual({ hello: 'DE Hello', menu: ['DE First', 'DE Second'] })
    expect(await f.read('out/en.json')).toEqual({ hello: 'Hello', menu: ['First', 'Second'] })
    expect((await f.lock()).version).toBe(8)
    expect(await f.engine.status()).toMatchObject({ totalKeys: 3, locales: [{ locale: 'de', translated: 3, missing: 0 }, { locale: 'fr', missing: 3 }] })
    expect((await f.engine.qa({ locales: ['de'] })).errors).toBe(0)
    await writeFile(join(f.cwd, 'out/de.json'), JSON.stringify({ hello: 'Hallo', menu: ['DE First', 'DE Second'] }))
    expect(await f.engine.adopt({ locales: ['de'] })).toMatchObject({ written: true, locales: [{ handEdited: 1 }] })
    expect((await f.lock()).groups[createGroupId('source', ['hello'])]?.targets.de?.origin).toBe('human')
    expect(await f.engine.review({ locales: ['de'] })).toMatchObject({ locales: [{ reviewed: 2, corrected: 0 }] })
    const calls = vi.mocked(f.adapter.translateBatch).mock.calls.length
    expect(await f.engine.translate({ locales: ['de'] })).toMatchObject({ translated: 0, pending: 0 })
    expect(vi.mocked(f.adapter.translateBatch)).toHaveBeenCalledTimes(calls)
    expect(await readdir(f.cwd)).not.toContain('.gitignore')
  })

  it('binds real review and reuses accepted review memory', async () => {
    const f = await fixture({ hello: 'Hello' })
    vi.mocked(f.adapter.translateBatch).mockImplementation(async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }))
    await f.engine.translate({ locales: ['de'] })
    expect((await f.engine.qa({ locales: ['de'] })).findings).toEqual(expect.arrayContaining([expect.objectContaining({ check: 'unchanged' })]))
    expect(await f.engine.review({ locales: ['de'], checks: ['unchanged'] })).toMatchObject({ locales: [{ reviewed: 1, unchanged: 1 }] })
    expect(f.adapter.review).toHaveBeenCalledTimes(1)
    expect(await f.engine.review({ locales: ['de'], checks: ['unchanged'] })).toMatchObject({ locales: [{ reviewed: 0 }] })
    expect(f.adapter.review).toHaveBeenCalledTimes(1)
  })

  it.each(['confirmation', 'correction'] as const)('exposes canonical typed group IDs for standalone review %s', async response => {
    const f = await fixture()
    vi.mocked(f.adapter.translateBatch).mockImplementation(async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }))
    await f.engine.translate({ locales: ['de'] })
    const correctedId = createGroupId('source', ['hello'])
    const ids = [correctedId, createGroupId('source', ['menu', 0]), createGroupId('source', ['menu', 1])]
    const review = f.adapter.review
    if (review === undefined) throw new Error('fixture adapter has no review')
    vi.mocked(review).mockImplementation(async () => ({
      corrections: response === 'correction' ? [{ id: correctedId, translatedValue: 'Hallo' }] : [],
      confirmedIds: response === 'correction' ? ids.slice(1) : ids,
      failed: 0, dropped: 0, notSent: 0,
    }))
    const result = await f.engine.review({ locales: ['de'], checks: ['unchanged'] })
    expect(review).toHaveBeenCalledTimes(1)
    const request = vi.mocked(review).mock.calls[0]?.[0]
    expect(request?.texts.map(text => parseGroupId(text.id))).toEqual([['source', ['hello']], ['source', ['menu', 0]], ['source', ['menu', 1]]])
    expect(request?.texts.map(text => text.id)).toEqual(ids)
    expect(result.locales).toMatchObject([{ reviewed: 3, corrected: response === 'correction' ? 1 : 0, unchanged: response === 'correction' ? 2 : 3, failed: 0 }])
    expect(result.correctedIds).toEqual(response === 'correction' ? { de: [correctedId] } : {})
    expect(await f.read('out/de.json')).toEqual({ hello: response === 'correction' ? 'Hallo' : 'Hello', menu: ['First', 'Second'] })
    const lock = await f.lock()
    for (const id of ids) expect(lock.groups[id]?.targets.de?.reviewed?.checks).toContain('unchanged')
    await f.engine.review({ locales: ['de'], checks: ['unchanged'] })
    expect(f.adapter.review).toHaveBeenCalledTimes(1)
  })

  it('refreshes discovered sources for every public operation and captures its explicit cwd', async () => {
    const f = await fixture({ hello: 'Hello' })
    const engine = createEngine({ ...f.config, sourceFiles: ['*.json'], lockFile: 'state.lock', outputDir: 'out' }, { cwd: f.cwd })
    expect((await engine.status()).totalKeys).toBe(1)
    await writeFile(join(f.cwd, 'second.json'), '{"other":"Other"}')
    expect((await engine.status()).totalKeys).toBe(2)
    expect((await engine.translate({ locales: ['de'] })).translated).toBe(2)
  })

  it('captures default cwd at construction', async () => {
    const f = await fixture({ hello: 'Hello' })
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(f.cwd)
    const engine = createEngine(f.config)
    cwd.mockRestore()
    expect((await engine.status()).totalKeys).toBe(1)
  })

  it.each([6, 7])('rejects legacy v%s on state readers but permits validation and explicit reset adoption', async version => {
    const f = await fixture({ hello: 'Hello' })
    await mkdir(join(f.cwd, 'out'))
    await writeFile(join(f.cwd, 'out/de.json'), '{"hello":"Hallo"}')
    await writeFile(join(f.cwd, '.lexaflow-lock.json'), JSON.stringify({ version, entries: {} }))
    await expect(f.engine.status()).rejects.toMatchObject({ code: 'LOCK_UNSUPPORTED_VERSION' })
    await expect(f.engine.qa()).rejects.toMatchObject({ code: 'LOCK_UNSUPPORTED_VERSION' })
    expect((await f.engine.validate()).isValid).toBe(true)
    expect(await f.engine.adopt({ locales: ['de'], resetLock: true })).toMatchObject({ written: true })
    expect((await f.lock()).version).toBe(8)
  })

  it('has no provider readiness for readonly/check/dry/no-work and supports opaque custom ids', async () => {
    const f = await fixture({ hello: 'Hello' })
    const offline = createEngine({ ...f.config, adapter: 'ai', ai: {} }, { cwd: f.cwd })
    await offline.status(); await offline.validate(); await offline.qa(); await offline.review()
    expect(await offline.translate({ check: true })).toMatchObject({ pending: 2 })
    expect(await offline.translate({ dry: true })).toMatchObject({ pending: 2 })
    await f.engine.translate()
    expect(await offline.translate()).toMatchObject({ translated: 0, pending: 0 })
    expect(vi.mocked(f.adapter.translateBatch).mock.calls[0]?.[0].texts[0]?.id).toBe(JSON.stringify(['source', 'hello', null, null]))
  })

  it('routes direct public orchestrators to grouped state and keeps idle public watch provider-free', async () => {
    const f = await fixture({ hello: 'Hello' })
    const context = { config: f.config, cwd: f.cwd, sources: [{ file: 'source.json', namespace: 'source' }], adapter: f.adapter }
    expect(await runGroupedPipeline(context, { locales: ['de'] })).toMatchObject({ translated: 1 })
    expect(await f.engine.status({ locales: ['de'] })).toMatchObject({ locales: [{ translated: 1, missing: 0 }] })
    expect(await runReview(context, { locales: ['de'] })).toMatchObject({ locales: [{ corrected: 0 }] })
    const createAdapter = vi.fn(async (): Promise<TranslationAdapter> => { throw new Error('Idle watch must not create a provider') })
    const engine = createLoadedEngine({ config: LexaflowConfigSchema.parse({ ...f.config, adapter: 'ai', ai: {} }), cwd: f.cwd, configFiles: [], createAdapter })
    const watching = await engine.watch()
    await engine.stopWatch()
    await watching.closed
    expect(createAdapter).not.toHaveBeenCalled()
  })

  it('estimates translate and review offline without constructing SDK models or requiring a key', async () => {
    const f = await fixture({ hello: 'Hello' })
    const createModel = vi.spyOn(getProviderDefinition('openai'), 'createModel').mockImplementation(() => { throw new Error('SDK constructor forbidden') })
    const engine = createEngine({ ...f.config, adapter: 'ai', ai: { provider: 'openai', review: false } }, { cwd: f.cwd })
    expect(await engine.translate({ locales: ['de'], dry: true })).toMatchObject({ pending: 1, estimate: { total: { requests: 1 } } })
    vi.mocked(f.adapter.translateBatch).mockImplementation(async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }))
    await f.engine.translate({ locales: ['de'] })
    expect(await engine.review({ locales: ['de'], checks: ['unchanged'], dry: true })).toMatchObject({ locales: [{ toReview: 1, reviewed: 0 }], estimate: { total: { requests: 1 } } })
    expect(createModel).not.toHaveBeenCalled()
  })

  it('retains provider-specific batch defaults for direct factory estimates', async () => {
    const f = await fixture(Object.fromEntries(Array.from({ length: 85 }, (_, index) => [`key${index}`, `Label ${index}`])))
    const engine = createEngine({ ...f.config, adapter: 'ai', ai: { provider: 'codex', review: false } }, { cwd: f.cwd })
    expect(await engine.translate({ locales: ['de'], dry: true })).toMatchObject({ estimate: { total: { requests: 2 } } })
  })

  it('defers missing DeepL env key through readonly and dry paths', async () => {
    vi.stubEnv('PUBLIC_ENGINE_MISSING_KEY', undefined)
    const f = await fixture({ hello: 'Hello' })
    const engine = createEngine({ ...f.config, adapter: 'deepl', deepl: { apiKey: '$PUBLIC_ENGINE_MISSING_KEY', freeApi: false, modelType: 'quality_optimized', formality: 'prefer_more', formalityPerLocale: {}, splitSentences: '0', glossaryIds: {}, customInstructions: [], batchSize: 50, includeKeyContext: true } }, { cwd: f.cwd })
    await engine.status(); await engine.translate({ dry: true })
    await expect(engine.translate()).rejects.toThrow(/PUBLIC_ENGINE_MISSING_KEY.*not set/)
  })

  it('allows an empty DeepL file section until eligible live work requires its key', async () => {
    const f = await fixture({ hello: 'Hello' })
    const engine = createEngine({ ...f.config, adapter: 'deepl', deepl: {} }, { cwd: f.cwd })
    await engine.status(); await engine.validate(); await engine.translate({ dry: true })
    await expect(engine.translate()).rejects.toThrow(/deepl.apiKey/)
  })

  it('loads actual shared/local config identities and refuses alias role collisions before provider work', async () => {
    const f = await fixture({ hello: 'Hello' })
    await writeFile(join(f.cwd, 'selected.json'), JSON.stringify({ sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'ai', ai: {}, lockFile: 'alias.json' }))
    await writeFile(join(f.cwd, 'lexaflow.config.local.json'), '{}')
    await symlink(join(f.cwd, 'selected.json'), join(f.cwd, 'alias.json'))
    const loaded = await loadLexaflowConfigWithSources({ cwd: f.cwd, configFile: 'selected.json', requireAiProvider: false })
    expect(loaded.configFiles).toEqual([join(f.cwd, 'selected.json'), join(f.cwd, 'lexaflow.config.local.json')])
    await expect(createLoadedEngine(loaded).translate()).rejects.toThrow(/collid/i)
  })

  it('binds public merge and the Git driver to the same disjoint locale state', async () => {
    const f = await fixture({ hello: 'Hello' })
    await f.engine.translate({ locales: ['de'] })
    const ours = await f.lock()
    await writeFile(join(f.cwd, 'ours.lock'), serializeLock(ours))
    await writeFile(join(f.cwd, 'base.lock'), serializeLock(emptyLock()))
    const alternate = createEngine({ ...f.config, lockFile: 'theirs.lock' }, { cwd: f.cwd })
    await alternate.translate({ locales: ['fr'] })
    expect(await mergeGroupedGitArtifacts({ base: 'base.lock', ours: 'ours.lock', theirs: 'theirs.lock', cwd: f.cwd })).toMatchObject({ exitCode: 0, conflicts: [], written: true })
    const merged = parseLock(await readFile(join(f.cwd, 'ours.lock'), 'utf8'), 'ours.lock')
    expect(Object.keys(merged.groups[createGroupId('source', ['hello'])]?.targets ?? {})).toEqual(['de', 'fr'])
    expect(await f.engine.mergeLocks({ sources: [{ file: 'theirs.lock', namespace: 'source' }] })).toMatchObject({ added: 1, conflicts: [], written: true })
    expect(Object.keys((await f.lock()).groups[createGroupId('source', ['hello'])]?.targets ?? {})).toEqual(['de', 'fr'])
  })

  it('has pure v8 public lock aliases and config-free import', async () => {
    expect(LOCK_VERSION).toBe(8)
    expect(parseLock(serializeLock(emptyLock()), 'lock')).toEqual({ version: 8, revision: 0, groups: {} })
    const f = await fixture({ hello: 'Hello' })
    await writeFile(join(f.cwd, 'runtime.json'), '{"menu":["First","Second"]}')
    await writeFile(join(f.cwd, 'lexaflow.config.ts'), 'throw new Error("ambient config must not load")')
    expect(await importRuntimeCatalog({ format: 'vue-i18n', input: 'runtime.json', output: 'imported.json', cwd: f.cwd })).toMatchObject({ written: true, imported: 2 })
    expect(await f.read('imported.json')).toEqual({ menu: ['First', 'Second'] })
  })
})
