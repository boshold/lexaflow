import { afterEach, describe, expect, it } from 'vitest'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { cleanupProjects, project } from './project-fixture.js'

afterEach(cleanupProjects)

describe('leaf-to-namespace refactor', () => {
  async function refactored() {
    const f = await project({ a: 'A', keep: 'Keep' }, { de: {}, fr: {} })
    await runGroupedPipeline(f.context)
    await f.writeSource({ a: { b: 'B' }, keep: 'Keep' })
    f.calls.splice(0)
    return f
  }

  it('reports the blocking orphan with the remedy and deletes nothing without --prune', async () => {
    const f = await refactored()
    for (const humanEdits of ['preserve', 'replace'] as const) {
      const result = await runGroupedPipeline(f.context, { humanEdits })
      expect(result).toMatchObject({ translated: 0, failed: 0, pending: 2 })
      const blocked = result.diagnostics.filter(diagnostic => diagnostic.code === 'OUTPUT_PATH_BLOCKED')
      expect(blocked).toEqual([
        expect.objectContaining({ locale: 'de', key: 'a.b', message: expect.stringContaining('--prune --locales de') }),
        expect.objectContaining({ locale: 'fr', key: 'a.b', message: expect.stringContaining('--prune --locales fr') }),
      ])
    }
    expect(f.calls).toEqual([])
    expect(await f.read('de')).toEqual({ a: 'DE A', keep: 'DE Keep' })
  })

  it('--prune removes the orphan leaf and writes the new nested message in one commit', async () => {
    const f = await refactored()
    const result = await runGroupedPipeline(f.context, { prune: true, locales: ['de'] })
    expect(result).toMatchObject({ translated: 1, failed: 0 })
    expect(await f.read('de')).toEqual({ a: { b: 'DE B' }, keep: 'DE Keep' })
    expect(await f.read('fr')).toEqual({ a: 'FR A', keep: 'FR Keep' })
    const lock = await f.lock()
    expect(lock.groups['["",["a"]]']?.targets).toEqual({ fr: expect.objectContaining({ origin: 'machine' }) })
    expect(lock.groups['["",["a","b"]]']?.targets.de?.origin).toBe('machine')
    expect(await runGroupedPipeline(f.context, { locales: ['de'] })).toMatchObject({ translated: 0, pending: 0 })
  })

  it('keeps an untracked blocking value even with --prune', async () => {
    const f = await project({ a: { b: 'B' } }, { de: { a: 'Handwritten' } })
    const result = await runGroupedPipeline(f.context, { prune: true })
    expect(result).toMatchObject({ translated: 0, pending: 1 })
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'OUTPUT_PATH_BLOCKED', message: expect.stringContaining('by hand') })]))
    expect(await f.read('de')).toEqual({ a: 'Handwritten' })
  })

  it('--prune removes an orphan namespace that blocks a new leaf (namespace back to leaf)', async () => {
    const f = await project({ a: { b: 'B', c: 'C' }, keep: 'Keep' }, { de: {} })
    await runGroupedPipeline(f.context)
    await f.writeSource({ a: 'A', keep: 'Keep' })
    const blocked = await runGroupedPipeline(f.context)
    expect(blocked).toMatchObject({ translated: 0, failed: 0 })
    expect(blocked.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'OUTPUT_PATH_BLOCKED', key: 'a', message: expect.stringContaining('--prune --locales de') })]))
    const result = await runGroupedPipeline(f.context, { prune: true })
    expect(result).toMatchObject({ translated: 1, failed: 0 })
    expect(await f.read('de')).toEqual({ a: 'DE A', keep: 'DE Keep' })
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 0, pending: 0 })
  })

  it('keeps a namespace with an untracked value under a new leaf even with --prune', async () => {
    const f = await project({ a: 'A' }, { de: { a: { x: 'Handwritten' } } })
    expect(await runGroupedPipeline(f.context, { prune: true })).toMatchObject({ translated: 0 })
    expect(await f.read('de')).toEqual({ a: { x: 'Handwritten' } })
  })
})

it('replaces deeply nested tracked leaves with one scalar without affecting adjacent keys', async () => {
  const f = await project({ a: { b: { c: 'C', d: 'D' } }, keep: 'Keep' }, { de: {} })
  await runGroupedPipeline(f.context)
  await f.writeSource({ a: 'A', keep: 'Keep' })
  expect(await runGroupedPipeline(f.context, { prune: true })).toMatchObject({ translated: 1, failed: 0, pending: 0 })
  expect(await f.read('de')).toEqual({ a: 'DE A', keep: 'DE Keep' })
})

it('preserves old translations and lock entries when the replacement translation fails', async () => {
  const f = await project({ a: { b: 'Before' }, keep: 'Keep' }, { de: {} })
  await runGroupedPipeline(f.context)
  const before = await f.read('de')
  const previous = await f.lock()
  await f.writeSource({ a: 'After', keep: 'Keep' })
  f.respond(() => ({ translations: [] }))
  const result = await runGroupedPipeline(f.context, { prune: true })
  expect(result.failed).toBeGreaterThan(0)
  expect(await f.read('de')).toEqual(before)
  expect((await f.lock()).groups).toEqual(previous.groups)
  f.respond(request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Danach' })) }))
  expect(await runGroupedPipeline(f.context, { prune: true })).toMatchObject({ translated: 1, pending: 0, failed: 0 })
  expect(await f.read('de')).toEqual({ a: 'Danach', keep: 'DE Keep' })
})

it('keeps a tracked scalar until all replacement children can be written together', async () => {
  const f = await project({ a: 'Original', keep: 'Keep' }, { de: {} })
  await runGroupedPipeline(f.context)
  const before = await f.read('de')
  const lock = await f.lock()
  await f.writeSource({ a: { b: 'First', c: 'Second' }, keep: 'Keep' })
  f.respond(request => ({ translations: request.texts.filter(text => text.value === 'First')
    .map(text => ({ id: text.id, translatedValue: 'Erste' })) }))
  const partial = await runGroupedPipeline(f.context, { prune: true })
  expect(partial.translated).toBe(0)
  expect(await f.read('de')).toEqual(before)
  expect((await f.lock()).groups).toEqual(lock.groups)
  f.respond(request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: 'DE ' + text.value })) }))
  expect(await runGroupedPipeline(f.context, { prune: true })).toMatchObject({ translated: 2, pending: 0, failed: 0 })
  expect(await f.read('de')).toEqual({ a: { b: 'DE First', c: 'DE Second' }, keep: 'DE Keep' })
})
