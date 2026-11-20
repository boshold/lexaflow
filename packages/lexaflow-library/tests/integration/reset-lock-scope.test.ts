import { writeFile } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { adoptGroupedOutputs } from '../../src/core/grouped-adopt.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { cleanupProjects, project } from './project-fixture.js'

afterEach(cleanupProjects)
const hello = '["",["hello"]]'

describe('--reset-lock is scoped to the selected locales', () => {
  it('adopt --reset-lock --locales fr keeps de state and counts cleared states', async () => {
    const f = await project({ hello: 'Hello' }, { de: {}, fr: {} })
    await runGroupedPipeline(f.context)
    const before = await f.lock()
    const result = await adoptGroupedOutputs(f.adoptContext, { locales: ['fr'], resetLock: true })
    expect(result).toMatchObject({ written: true, cleared: 1, locales: [{ locale: 'fr', adopted: 1 }] })
    const after = await f.lock()
    expect(after.groups[hello]?.targets.de).toEqual(before.groups[hello]?.targets.de)
    expect(after.groups[hello]?.targets.fr?.origin).toBe('baseline')
  })

  it('translate --reset-lock --locales fr keeps de state', async () => {
    const f = await project({ hello: 'Hello', bye: 'Bye' }, { de: {}, fr: {} })
    await runGroupedPipeline(f.context)
    const before = await f.lock()
    await runGroupedPipeline(f.context, { resetLock: true, locales: ['fr'] })
    const after = await f.lock()
    expect(after.groups[hello]?.targets.de).toEqual(before.groups[hello]?.targets.de)
    expect(after.groups[hello]?.targets.fr).toBeUndefined()
    expect(after.revision).toBe(before.revision + 1)
  })

  it('replaces an unreadable lock wholesale and reports which locales lost state', async () => {
    const f = await project({ hello: 'Hello' }, { de: { hello: 'Hallo' }, fr: { hello: 'Bonjour' } })
    await writeFile(f.lockFile, '{"version":7,"entries":{}}')
    const result = await adoptGroupedOutputs(f.adoptContext, { locales: ['fr'], resetLock: true })
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'LOCK_REPLACED', severity: 'warning',
      message: expect.stringContaining('de now have no recorded state') })]))
    expect(Object.keys((await f.lock()).groups[hello]?.targets ?? {})).toEqual(['fr'])
  })

  it('keeps the translations of a cancelled run that replaces an unreadable lock', async () => {
    const f = await project({ hello: 'Hello' }, { de: {} })
    await writeFile(f.lockFile, '{"version":7,"entries":{}}')
    const controller = new AbortController()
    f.respond((request) => {
      controller.abort()
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }
    })
    const result = await runGroupedPipeline(f.context, { resetLock: true, signal: controller.signal })
    expect(result).toMatchObject({ translated: 1, failed: 0 })
    expect(result.diagnostics.map(diagnostic => diagnostic.code)).not.toContain('WRITE_FAILED')
    expect(await f.read('de')).toEqual({ hello: 'DE Hello' })
    expect((await f.lock()).groups[hello]?.targets.de?.origin).toBe('machine')
  })
})
