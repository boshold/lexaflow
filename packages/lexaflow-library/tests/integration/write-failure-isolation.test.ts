import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { cleanupProjects, project } from './project-fixture.js'

afterEach(cleanupProjects)
const usage = { requests: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.01, paidEquivalentUsd: 0.01, model: 'fake' }

describe('write failures keep paid work', () => {
  it('fails only the unwritable group; the rest of every locale commits and usage is kept', async () => {
    const f = await project({ panel: 'Panel', title: 'Title' }, { de: { panel: { manual: 'Hand' } }, fr: {} })
    f.respond(request => ({ usage, translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale} ${text.value}` })) }))
    const result = await runGroupedPipeline(f.context, { humanEdits: 'replace' })
    expect(result).toMatchObject({ translated: 3, failed: 1 })
    expect(result.usage?.total.requests).toBe(2)
    expect(result.errors).toEqual([expect.objectContaining({ key: 'panel', locale: 'de', error: 'OUTPUT_COLLISION' })])
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'OUTPUT_COLLISION', locale: 'de', key: 'panel' })]))
    expect(await f.read('de')).toEqual({ panel: { manual: 'Hand' }, title: 'de Title' })
    expect(await f.read('fr')).toEqual({ panel: 'fr Panel', title: 'fr Title' })
    expect((await f.lock()).groups['["",["title"]]']?.targets.de?.origin).toBe('machine')
    expect((await f.lock()).groups['["",["panel"]]']?.targets.de).toBeUndefined()
  })

  it('fails only the locale whose transaction cannot be staged and continues with later locales', async () => {
    const f = await project({ title: 'Title' }, { de: {}, fr: {} })
    f.respond(request => ({ usage, translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale} ${text.value}` })) }))
    f.context.transactionBarrier = async (point, journal) => {
      if (point === 'staged' && journal.locale === 'de') throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    }
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: 1, failed: 1 })
    expect(result.usage?.total.requests).toBe(2)
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'WRITE_FAILED', locale: 'de', message: expect.stringContaining('ENOSPC') })]))
    expect(await f.read('fr')).toEqual({ title: 'fr Title' })
    expect(await f.read('de')).toEqual({})
    expect((await readdir(join(f.cwd, 'out'))).sort()).toEqual(['de.json', 'en.json', 'fr.json'])
    expect((await readdir(f.cwd)).filter(name => name.includes('transaction'))).toEqual([])
  })
})
