import { afterEach, describe, expect, it } from 'vitest'
import { adoptGroupedOutputs } from '../../src/core/grouped-adopt.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { createGroupedInspectionServices } from '../../src/core/grouped-status.js'
import { cleanupProjects, project } from './project-fixture.js'

afterEach(cleanupProjects)

describe('hand-written locales keep adopted values (#98)', () => {
  it('refreshes generated values on source change but never adopted ones', async () => {
    const f = await project({ cart: { title: 'Cart', empty: 'Empty' } }, { de: { cart: { title: 'Warenkorb' } }, fr: {} },
      { handWrittenLocales: ['de'] })
    await adoptGroupedOutputs(f.adoptContext, { locales: ['de'] })
    await runGroupedPipeline(f.context)
    expect(await f.read('de')).toEqual({ cart: { title: 'Warenkorb', empty: 'DE Empty' } })
    await f.writeSource({ cart: { title: 'Shopping cart', empty: 'Nothing here' } })
    const result = await runGroupedPipeline(f.context)
    expect(await f.read('de')).toEqual({ cart: { title: 'Warenkorb', empty: 'DE Nothing here' } })
    expect(await f.read('fr')).toEqual({ cart: { title: 'FR Shopping cart', empty: 'FR Nothing here' } })
    expect(result).toMatchObject({ pending: 0, outdatedProtected: 1 })
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'HAND_WRITTEN_OUTDATED', locale: 'de', severity: 'warning',
      message: expect.stringContaining('adopt --locales de') })]))
    expect((await f.lock()).groups['["",["cart","title"]]']?.targets.de?.origin).toBe('baseline')
  })

  it('keeps a human-origin value of a hand-written locale even when unchanged since acceptance', async () => {
    const f = await project({ title: 'Cart' }, { de: { title: 'Warenkorb' } }, { handWrittenLocales: ['de'] })
    await runGroupedPipeline(f.context)
    await f.writeSource({ title: 'Cart!' })
    await adoptGroupedOutputs(f.adoptContext, { locales: ['de'] })
    expect((await f.lock()).groups['["",["title"]]']?.targets.de?.origin).toBe('human')
    await f.writeSource({ title: 'Shopping cart' })
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 0, pending: 0, outdatedProtected: 1 })
    expect(await f.read('de')).toEqual({ title: 'Warenkorb' })
  })

  it('status reports outdated protected values and --check does not fail on them', async () => {
    const f = await project({ title: 'Cart' }, { de: { title: 'Warenkorb' } }, { handWrittenLocales: ['de'] })
    await adoptGroupedOutputs(f.adoptContext, { locales: ['de'] })
    await f.writeSource({ title: 'Shopping cart' })
    expect(await runGroupedPipeline(f.context, { check: true })).toMatchObject({ pending: 0, outdatedProtected: 1 })
    const status = await createGroupedInspectionServices(f.adoptContext).status()
    expect(status.locales).toEqual([expect.objectContaining({ locale: 'de', outdated: 1, outdatedProtected: 1, handWritten: true })])
  })
})
