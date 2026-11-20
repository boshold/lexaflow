import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { composeGroupEngine } from '../../src/api/group-engine.js'
import { adoptGroupedOutputs, createGroupedAdoptionService, type GroupedAdoptContext } from '../../src/core/grouped-adopt.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { parseGroupLock, serializeGroupLock } from '../../src/lock/v8-codec.js'
import type { GroupEngineServices } from '../../src/types/group-engine.js'

const directories: string[] = []
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }); vi.restoreAllMocks() })
async function fixture(source: unknown = { hello: 'Hello' }, target: unknown = { hello: 'Hallo' }, overrides: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(resolve('.grouped-adopt-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify(source))
  await mkdir(join(cwd, 'out'))
  const output = JSON.stringify(target, null, 3) + '\n'
  await writeFile(join(cwd, 'out/de.json'), output)
  const context: GroupedAdoptContext = { cwd, sources: [{ file: 'source.json', namespace: '' }],
    config: { sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'fake', ...overrides } }
  const lockFile = join(cwd, '.lexaflow-lock.json')
  const lock = async () => parseGroupLock(await readFile(lockFile, 'utf8'), lockFile)
  return { cwd, context, lockFile, lock, output }
}
const hello = '["",["hello"]]'

describe('grouped adoption', () => {
  it('binds offline adoption to the facade, preserving source/output bytes and true no-op revision/mtime', async () => {
    const f = await fixture()
    const unavailable = async (): Promise<never> => { throw new Error('Unexpected service') }
    const services: GroupEngineServices = { translate: unavailable, validate: unavailable, status: unavailable, qa: unavailable, review: unavailable,
      adopt: createGroupedAdoptionService(f.context), suggestGlossary: unavailable, mergeLocks: unavailable, watch: unavailable, async stopWatch() {} }
    const engine = composeGroupEngine(services)
    const source = await readFile(join(f.cwd, 'source.json'))
    expect(await engine.adopt({ locales: ['de'] })).toMatchObject({ written: true, cleared: 0, invalid: 0, locales: [{ adopted: 1, handEdited: 0 }] })
    expect((await f.lock()).groups[hello]?.targets.de?.origin).toBe('baseline')
    const before = await readFile(f.lockFile)
    const metadata = await stat(f.lockFile)
    expect(await engine.adopt({ locales: ['de'] })).toMatchObject({ written: false, locales: [{ unchanged: 1, adopted: 0 }] })
    expect(await readFile(f.lockFile)).toEqual(before)
    expect((await stat(f.lockFile)).mtimeMs).toBe(metadata.mtimeMs)
    expect(await readFile(join(f.cwd, 'source.json'))).toEqual(source)
    expect(await readFile(join(f.cwd, 'out/de.json'), 'utf8')).toBe(f.output)
  })

  it('accepts equal wording with changed source as human with no hand edit; recorded edits count separately', async () => {
    const f = await fixture()
    await adoptGroupedOutputs(f.context, { locales: ['de'] })
    const accepted = await f.lock()
    const state = accepted.groups[hello]?.targets.de
    if (!state) throw new Error('Expected target')
    state.reviewed = { valueHash: state.valueHash, policyHash: 'b'.repeat(64), checks: ['encoding'] }
    await writeFile(f.lockFile, serializeGroupLock(accepted))
    const previous = state.inputHash
    await writeFile(join(f.cwd, 'source.json'), '{"hello":"Hello again"}')
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'] })).toMatchObject({ locales: [{ adopted: 1, handEdited: 0, unchanged: 0 }] })
    expect((await f.lock()).groups[hello]?.targets.de).toMatchObject({ origin: 'human' })
    expect((await f.lock()).groups[hello]?.targets.de?.inputHash).not.toBe(previous)
    expect((await f.lock()).groups[hello]?.targets.de?.reviewed).toBeUndefined()
    await writeFile(join(f.cwd, 'out/de.json'), '{"hello":"My edit"}')
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'] })).toMatchObject({ locales: [{ adopted: 1, handEdited: 1 }] })
  })

  it('preserves machine origin and matching review memory on fully current acceptance', async () => {
    const f = await fixture()
    await adoptGroupedOutputs(f.context, { locales: ['de'] })
    const lock = await f.lock()
    const state = lock.groups[hello]?.targets.de
    if (!state) throw new Error('Expected target')
    state.origin = 'machine'
    state.reviewed = { valueHash: state.valueHash, policyHash: 'a'.repeat(64), checks: ['encoding'] }
    await writeFile(f.lockFile, serializeGroupLock(lock))
    const before = await readFile(f.lockFile)
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'] })).toMatchObject({ written: false, locales: [{ unchanged: 1 }] })
    expect(await readFile(f.lockFile)).toEqual(before)
  })

  it('counts missing/invalid groups exactly and only accepts exact standalone authored blanks', async () => {
    const f = await fixture({ good: 'Good', missing: 'Missing', invalid: 'Hello {{name}}', blank: ' ', arbitrary: 'Nonblank', plural: { $one: '{{count}} item', $other: '{{count}} items' } },
      { good: 'Gut', invalid: 'Missing placeholder', blank: ' ', arbitrary: '', plural: '{count} Ding | ' })
    const result = await adoptGroupedOutputs(f.context, { locales: ['de'] })
    expect(result).toMatchObject({ invalid: 3, locales: [{ adopted: 2, missing: 1 }] })
    expect(Object.keys((await f.lock()).groups)).toHaveLength(2)
    expect(await readFile(join(f.cwd, 'out/de.json'), 'utf8')).toBe(f.output)
  })

  it('explicitly accepts a gate-valid constant count and refuses unsupported partial layouts', async () => {
    const f = await fixture({ count: { $one: '{{count}} item', $other: '{{count}} items' } }, { count: '{count} Ding' })
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'] })).toMatchObject({ invalid: 0, locales: [{ adopted: 1 }] })
    expect((await f.lock()).groups['["",["count"]]']?.targets.de?.count).toBe(true)
    const invalid = await fixture({ count: { $one: '{{count}} item', $other: '{{count}} items' } }, { count: '{count} a | {count} b | {count} c | {count} d' })
    expect(await adoptGroupedOutputs(invalid.context, { locales: ['de'] })).toMatchObject({ invalid: 1, written: false })
  })

  it('preserves unrelated locales/groups and locale order does not affect decisions', async () => {
    const f = await fixture(undefined, undefined, { targetLocales: ['de', 'fr'] })
    await writeFile(join(f.cwd, 'out/fr.json'), '{"hello":"Bonjour"}')
    await adoptGroupedOutputs(f.context, { locales: ['de', 'fr'] })
    const previous = await f.lock()
    await writeFile(join(f.cwd, 'source.json'), '{"hello":"New source"}')
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'] })).toMatchObject({ cleared: 0, locales: [{ adopted: 1 }] })
    expect((await f.lock()).groups[hello]?.targets.fr).toEqual(previous.groups[hello]?.targets.fr)
    await writeFile(f.lockFile, serializeGroupLock(previous))
    const first = await adoptGroupedOutputs(f.context, { locales: ['fr', 'de'] })
    await writeFile(f.lockFile, serializeGroupLock(previous))
    const second = await adoptGroupedOutputs(f.context, { locales: ['de', 'fr'] })
    expect(first.locales.toSorted((a, b) => a.locale.localeCompare(b.locale))).toEqual(second.locales)
  })

  it.each(['{"version":7,"entries":{}}', 'invalid JSON'])('refuses old/invalid locks unless explicitly rebuilt: %s', async old => {
    const f = await fixture()
    await writeFile(f.lockFile, old)
    await expect(adoptGroupedOutputs(f.context, { locales: ['de'] })).rejects.toHaveProperty('code')
    const before = await readdir(f.cwd, { recursive: true })
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'], resetLock: true, dry: true })).toMatchObject({ written: false, locales: [{ adopted: 1 }] })
    expect(await readFile(f.lockFile, 'utf8')).toBe(old)
    expect(await readdir(f.cwd, { recursive: true })).toEqual(before)
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'], resetLock: true })).toMatchObject({ written: true })
    expect(await f.lock()).toMatchObject({ revision: 1 })
    expect((await f.lock()).groups[hello]?.targets.de?.origin).toBe('baseline')
    expect(await readFile(join(f.cwd, 'out/de.json'), 'utf8')).toBe(f.output)
  })

  const invalidSelections: string[][] = [[], ['en'], ['unknown']]
  it.each(invalidSelections.map(locales => ({ locales })))('rejects invalid locale selection $locales without writes', async ({ locales }) => {
    const f = await fixture()
    const before = await readdir(f.cwd, { recursive: true })
    await expect(adoptGroupedOutputs(f.context, { locales })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' })
    expect(await readdir(f.cwd, { recursive: true })).toEqual(before)
  })

  it.each(['source', 'output'] as const)('retains original %s CAS and leaves state uncommitted on staged conflict', async kind => {
    const f = await fixture({ items: ['One', 'Two'] }, { items: ['Eins', 'Zwei'] })
    f.context.transactionBarrier = async point => {
      if (point === 'staged') await writeFile(join(f.cwd, kind === 'source' ? 'source.json' : 'out/de.json'), kind === 'source' ? '{"items":["Changed","Two"]}' : '{"items":["Edited","Zwei"]}')
    }
    const result = await adoptGroupedOutputs(f.context, { locales: ['de'] })
    expect(result.written).toBe(false)
    expect(result.locales[0]?.adopted).toBe(0)
    expect(result.diagnostics.some(diagnostic => diagnostic.code === (kind === 'source' ? 'SOURCE_CHANGED' : 'OUTPUT_CHANGED'))).toBe(true)
    await expect(readFile(f.lockFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports a durable commit despite cleanup interruption and recovers on restart', async () => {
    const f = await fixture()
    f.context.transactionBarrier = point => { if (point === 'committed') throw new Error('Interrupted') }
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'] })).toMatchObject({ written: true, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'RECOVERY_REQUIRED' })]) })
    f.context.transactionBarrier = undefined
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'] })).toMatchObject({ written: false, locales: [{ unchanged: 1 }] })
  })

  it('recovers a pending source-artifact transaction before accepting targets', async () => {
    const f = await fixture()
    f.context.transactionBarrier = point => { if (point === 'committed') throw new Error('Interrupted') }
    expect(await runGroupedPipeline(f.context)).toMatchObject({ sourceFilesWritten: 1, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'RECOVERY_REQUIRED' })]) })
    f.context.transactionBarrier = undefined
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'] })).toMatchObject({ written: true, locales: [{ adopted: 1 }] })
    expect(await readFile(join(f.cwd, 'out/de.json'), 'utf8')).toBe(f.output)
  })

  it('dry missing output creates no output directory, lock, guard or journal', async () => {
    const f = await fixture()
    await rm(join(f.cwd, 'out'), { recursive: true })
    const before = await readdir(f.cwd, { recursive: true })
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'], dry: true, resetLock: true })).toMatchObject({ written: false, locales: [{ missing: 1 }] })
    expect(await readdir(f.cwd, { recursive: true })).toEqual(before)
  })

  it('discovers target plural forms offline and retains encoding/script content for QA', async () => {
    const f = await fixture({ count: { $one: '{{count}} item', $other: '{{count}} items' }, existing: 'Hello' }, { count: '{count} Ding', existing: '\uFFFD\u0416' }, { targetLocales: ['de', 'ar'], output: { pipePlurals: 'cldr' } })
    await writeFile(join(f.cwd, 'out/ar.json'), JSON.stringify({ count: '{count} Ding', existing: 'Value' }))
    expect(await adoptGroupedOutputs(f.context, { locales: ['de', 'ar'] })).toMatchObject({ invalid: 0, locales: [{ adopted: 2 }, { adopted: 2 }] })
    expect(await readFile(join(f.cwd, 'out/de.json'), 'utf8')).toBe(f.output)
  })

  it('resets valid v8 monotonically, rebuilds only requested baselines and keeps other locales', async () => {
    const f = await fixture(undefined, undefined, { targetLocales: ['de', 'fr'] })
    await writeFile(join(f.cwd, 'out/fr.json'), '{"hello":"Bonjour"}')
    await adoptGroupedOutputs(f.context, { locales: ['de', 'fr'] })
    const before = await f.lock()
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'], resetLock: true })).toMatchObject({ written: false, cleared: 1, locales: [{ adopted: 1, handEdited: 0 }] })
    expect(await f.lock()).toEqual(before)
    await writeFile(join(f.cwd, 'out/de.json'), '{"hello":"Servus"}')
    expect(await adoptGroupedOutputs(f.context, { locales: ['de'], resetLock: true })).toMatchObject({ written: true, locales: [{ adopted: 1, handEdited: 0 }] })
    expect((await f.lock()).revision).toBe(before.revision + 1)
    expect((await f.lock()).groups[hello]?.targets.de?.origin).toBe('baseline')
    expect((await f.lock()).groups[hello]?.targets.fr).toEqual(before.groups[hello]?.targets.fr)
  })

  it.each(['{"version":7,"entries":{}}', 'invalid JSON'])('translation reset reuses explicit rebuild for %s while check/dry stay read-only', async old => {
    const f = await fixture()
    await writeFile(f.lockFile, old)
    const before = await readdir(f.cwd, { recursive: true })
    for (const mode of ['dry', 'check'] as const) {
      expect(await runGroupedPipeline(f.context, { resetLock: true, [mode]: true })).toMatchObject({ translated: 0 })
      expect(await readdir(f.cwd, { recursive: true })).toEqual(before)
      expect(await readFile(f.lockFile, 'utf8')).toBe(old)
    }
    expect(await runGroupedPipeline(f.context, { resetLock: true })).toMatchObject({ translated: 0 })
    expect(await f.lock()).toMatchObject({ revision: expect.any(Number), groups: {} })
  })
})
