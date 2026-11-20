import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { createGroupedInspectionServices } from '../../src/core/grouped-status.js'
import { cleanupProjects, project } from './project-fixture.js'

afterEach(cleanupProjects)

describe('pending groups with reasons (#90)', () => {
  it('lists pending groups by locale, namespace, key and reason in --check, --dry and status', async () => {
    const f = await project({ a: 'A', b: 'B', c: 'C', d: 'D' }, { de: {} })
    await runGroupedPipeline(f.context)
    await f.writeSource({ a: 'A2', b: 'B', c: 'C', d: 'D', e: 'E' })
    await writeFile(join(f.cwd, 'out/de.json'), JSON.stringify({ a: 'DE A', b: 'Hand', c: 'DE C', d: { x: 'bad' } }))
    const expected = [
      { locale: 'de', namespace: '', key: 'a', reason: 'stale' },
      { locale: 'de', namespace: '', key: 'b', reason: 'drift' },
      { locale: 'de', namespace: '', key: 'd', reason: 'invalid' },
      { locale: 'de', namespace: '', key: 'e', reason: 'missing' },
    ]
    for (const options of [{ check: true }, { dry: true }]) {
      const result = await runGroupedPipeline(f.context, options)
      expect(result.pendingGroups).toEqual(expected)
      expect(result.pendingGroupsOmitted).toEqual({})
    }
    const status = await createGroupedInspectionServices(f.adoptContext).status()
    expect(status.locales[0]).toMatchObject({ pendingGroups: expected, pendingGroupsOmitted: 0 })
  })

  it('caps the list at 50 per locale and counts the rest per locale', async () => {
    const source = Object.fromEntries(Array.from({ length: 53 }, (_, index) => [`k${String(index).padStart(2, '0')}`, `V${index}`]))
    const f = await project(source, { de: {}, fr: {} })
    const result = await runGroupedPipeline(f.context, { check: true })
    expect(result.pendingGroups?.filter(group => group.locale === 'de')).toHaveLength(50)
    expect(result.pendingGroups?.filter(group => group.locale === 'fr')).toHaveLength(50)
    expect(result.pendingGroupsOmitted).toEqual({ de: 3, fr: 3 })
    const status = await createGroupedInspectionServices(f.adoptContext).status()
    expect(status.locales.map(locale => [locale.pendingGroups?.length, locale.pendingGroupsOmitted])).toEqual([[50, 3], [50, 3]])
  })

  it('names untracked values and blocked paths', async () => {
    const f = await project({ a: 'A', b: { c: 'C' } }, { de: { a: 'Hallo', b: 'Old' } })
    const result = await runGroupedPipeline(f.context, { check: true })
    expect(result.pendingGroups).toEqual([
      { locale: 'de', namespace: '', key: 'a', reason: 'untracked' },
      { locale: 'de', namespace: '', key: 'b.c', reason: 'blocked' },
    ])
  })
})
