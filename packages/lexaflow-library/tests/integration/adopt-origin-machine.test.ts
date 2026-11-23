import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { adoptGroupedOutputs } from '../../src/core/grouped-adopt.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { mergeGroupedLocks } from '../../src/lock/group-merge-service.js'
import { parseGroupLock, serializeGroupLock } from '../../src/lock/v8-codec.js'
import type { TranslationAdapter } from '../../src/types/adapter.js'
import type { LexaflowEngine } from '../../src/types/group-engine.js'
import { createGroupedCommandHandlers } from '../../../lexaflow/src/cli/grouped-commands.js'
import { createJsonReporter } from '../../../lexaflow/src/cli/json-reporter.js'

const directories: string[] = []
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }) })

const item = '["",["demo","item"]]'
const other = '["",["demo","other"]]'

async function fixture(overrides: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(resolve('.adopt-origin-'))
  directories.push(cwd)
  await mkdir(join(cwd, 'out'))
  const writeSource = (item: string) => writeFile(join(cwd, 'source.json'), JSON.stringify({ demo: { item, other: 'Datei öffnen' } }))
  await writeSource('Datei löschen')
  const write = (locale: string, value: unknown) => writeFile(join(cwd, `out/${locale}.json`), JSON.stringify(value))
  await write('fr', { demo: { item: 'Supprimer le fichier', other: 'Ouvrir le fichier' } })
  await write('es', { demo: { item: 'Eliminar archivo', other: 'Abrir archivo' } })
  const config = { sourceLocale: 'de', targetLocales: ['es', 'fr'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'fake', ...overrides }
  const calls: string[] = []
  const adapter: TranslationAdapter = { name: 'fake', checkStatus: vi.fn(async () => ({ available: true })), validateConfig: vi.fn(),
    translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async request => ({ translations: request.texts.map(text => {
      calls.push(`${request.targetLocale}:${text.value}`)
      return { id: text.id, translatedValue: `${request.targetLocale} ${text.value}` }
    }) })) }
  const context = { cwd, config, sources: [{ file: 'source.json', namespace: '' }] }
  const lockFile = join(cwd, '.lexaflow-lock.json')
  const lock = async () => parseGroupLock(await readFile(lockFile, 'utf8'), lockFile)
  const read = async (locale: string) => JSON.parse(await readFile(join(cwd, `out/${locale}.json`), 'utf8'))
  const origin = async (id: string, locale: string) => (await lock()).groups[id]?.targets[locale]?.origin
  return { cwd, context, calls, write, writeSource, lock, lockFile, read, origin, pipeline: { ...context, createAdapter: () => adapter } }
}

describe('adopt --origin machine', () => {
  it('keeps machine-made locales replaceable after a reset while baseline locales stay protected', async () => {
    const f = await fixture()
    expect(await adoptGroupedOutputs(f.context, { locales: ['fr'], resetLock: true, origin: 'machine' }))
      .toMatchObject({ written: true, locales: [{ locale: 'fr', adopted: 2, origins: { machine: 2, baseline: 0, human: 0 } }] })
    expect(await adoptGroupedOutputs(f.context, { locales: ['es'] })).toMatchObject({ locales: [{ locale: 'es', adopted: 2 }] })
    expect([await f.origin(item, 'fr'), await f.origin(item, 'es')]).toEqual(['machine', 'baseline'])
    expect(await runGroupedPipeline(f.pipeline, { check: true })).toMatchObject({ pending: 0 })

    await f.writeSource('Datei endgültig löschen')
    expect(await runGroupedPipeline(f.pipeline, { mode: 'missing' })).toMatchObject({ translated: 0 })
    expect(f.calls).toEqual([])
    const result = await runGroupedPipeline(f.pipeline)
    expect(result).toMatchObject({ translated: 1, failed: 0, protected: 2, pending: 1 })
    expect(f.calls).toEqual(['fr:Datei endgültig löschen'])
    expect((await f.read('fr')).demo).toEqual({ item: 'fr Datei endgültig löschen', other: 'Ouvrir le fichier' })
    expect((await f.read('es')).demo.item).toBe('Eliminar archivo')
    expect(await f.origin(item, 'fr')).toBe('machine')
  })

  it('converts stale recorded baselines without accepting the current source, so the next incremental run translates them', async () => {
    const f = await fixture()
    await adoptGroupedOutputs(f.context, { locales: ['es', 'fr'], resetLock: true })
    await f.writeSource('Datei endgültig löschen')
    const before = await f.lock()
    const dry = await adoptGroupedOutputs(f.context, { locales: ['fr'], origin: 'machine', dry: true })
    expect(dry).toMatchObject({ written: false, locales: [{ adopted: 2, unchanged: 0, origins: { machine: 2, baseline: 0, human: 0 } }] })
    expect(await f.lock()).toEqual(before)

    await adoptGroupedOutputs(f.context, { locales: ['fr'], origin: 'machine' })
    const after = await f.lock()
    expect(after.groups[item]?.targets.fr).toEqual({ ...before.groups[item]?.targets.fr, origin: 'machine' })
    expect(after.groups[item]?.targets.es).toEqual(before.groups[item]?.targets.es)
    expect(await adoptGroupedOutputs(f.context, { locales: ['fr'], origin: 'machine' })).toMatchObject({ written: false, locales: [{ adopted: 0, unchanged: 2 }] })

    expect(await runGroupedPipeline(f.pipeline)).toMatchObject({ translated: 1, protected: 2, pending: 1 })
    expect(f.calls).toEqual(['fr:Datei endgültig löschen'])
  })

  it('converts current recorded baselines with nothing to translate afterwards', async () => {
    const f = await fixture()
    await adoptGroupedOutputs(f.context, { locales: ['es', 'fr'], resetLock: true })
    expect(await adoptGroupedOutputs(f.context, { locales: ['fr'], origin: 'machine' })).toMatchObject({ locales: [{ adopted: 2, origins: { machine: 2, baseline: 0, human: 0 } }] })
    expect(await f.origin(item, 'fr')).toBe('machine')
    expect(await runGroupedPipeline(f.pipeline)).toMatchObject({ translated: 0, pending: 0, failed: 0 })
    expect(f.calls).toEqual([])
  })

  it('never converts human states and records changed values as human', async () => {
    const f = await fixture()
    await adoptGroupedOutputs(f.context, { locales: ['fr'], resetLock: true })
    const lock = await f.lock()
    const state = lock.groups[other]?.targets.fr
    if (!state) throw new Error('Missing state')
    state.origin = 'human'
    await writeFile(f.lockFile, serializeGroupLock(lock))
    await f.write('fr', { demo: { item: 'Effacer le fichier', other: 'Ouvrir le fichier' } })
    expect(await adoptGroupedOutputs(f.context, { locales: ['fr'], origin: 'machine' }))
      .toMatchObject({ locales: [{ adopted: 1, handEdited: 1, unchanged: 1, origins: { machine: 0, baseline: 0, human: 1 } }] })
    expect([await f.origin(item, 'fr'), await f.origin(other, 'fr')]).toEqual(['human', 'human'])
  })

  it('protects a hand edit made after the conversion', async () => {
    const f = await fixture()
    await adoptGroupedOutputs(f.context, { locales: ['fr'], resetLock: true, origin: 'machine' })
    await f.write('fr', { demo: { item: 'Effacer le fichier', other: 'Ouvrir le fichier' } })
    await f.writeSource('Datei endgültig löschen')
    expect(await runGroupedPipeline(f.pipeline, { locales: ['fr'] })).toMatchObject({ translated: 0, protected: 1 })
    expect(f.calls).toEqual([])
    expect((await f.read('fr')).demo.item).toBe('Effacer le fichier')
    expect(await f.origin(item, 'fr')).toBe('human')
  })

  it('leaves an invalid present value unaccepted on a reset with origin machine and exits 1', async () => {
    const f = await fixture()
    await f.write('fr', { demo: { item: 'Supprimer le fichier {', other: 'Ouvrir le fichier' } })
    const result = await adoptGroupedOutputs(f.context, { locales: ['fr'], resetLock: true, origin: 'machine' })
    expect(result).toMatchObject({ invalid: 1, locales: [{ adopted: 1, origins: { machine: 1, baseline: 0, human: 0 } }] })
    expect(await f.origin(item, 'fr')).toBeUndefined()
    expect(await f.origin(other, 'fr')).toBe('machine')
    const unavailable = async (): Promise<never> => { throw new Error('Unexpected service') }
    const engine: LexaflowEngine = { adopt: options => adoptGroupedOutputs(f.context, options), translate: unavailable, validate: unavailable, status: unavailable,
      qa: unavailable, review: unavailable, suggestGlossary: unavailable, mergeLocks: unavailable, watch: unavailable, async stopWatch() {} }
    const sink = new Writable({ write(_chunk, _encoding, done) { done() } })
    const handlers = createGroupedCommandHandlers({ engineFactory: async () => ({ engine, sourceLocale: 'de' }), importCatalog: unavailable,
      reporter: createJsonReporter({ json: true, stdout: sink, stderr: sink, env: {}, isTTY: false }), cwd: f.cwd, env: {} })
    expect(await handlers.adopt({ locales: 'fr', resetLock: true, origin: 'machine', json: true })).toBe(1)
    expect(await f.origin(item, 'fr')).toBeUndefined()
  })

  it('refuses hand-written locales before writing anything', async () => {
    const f = await fixture({ handWrittenLocales: ['es'] })
    await expect(adoptGroupedOutputs(f.context, { locales: ['es', 'fr'], resetLock: true, origin: 'machine' }))
      .rejects.toMatchObject({ code: 'INVALID_OPTIONS', exitCode: 2, message: expect.stringContaining('hand-written locales: es') })
    expect(await readdir(f.cwd)).not.toContain('.lexaflow-lock.json')
  })

  it('keeps default adoption as baseline and adds only the origin counts', async () => {
    const f = await fixture()
    const result = await adoptGroupedOutputs(f.context, { locales: ['fr'], resetLock: true })
    expect(result.locales).toEqual([{ locale: 'fr', adopted: 2, handEdited: 0, unchanged: 0, missing: 0, origins: { machine: 0, baseline: 2, human: 0 } }])
    expect(await f.origin(item, 'fr')).toBe('baseline')
  })

  it('keeps the machine origin through a lock merge', async () => {
    const f = await fixture()
    await adoptGroupedOutputs(f.context, { locales: ['fr'], resetLock: true, origin: 'machine' })
    const destination = join(f.cwd, 'merged.lock')
    expect(await mergeGroupedLocks({ lockFile: destination, cwd: f.cwd }, { sources: [{ file: f.lockFile, namespace: '' }] })).toMatchObject({ added: 2 })
    const merged = parseGroupLock(await readFile(destination, 'utf8'), destination)
    expect(merged.groups[item]?.targets.fr?.origin).toBe('machine')
  })
})
