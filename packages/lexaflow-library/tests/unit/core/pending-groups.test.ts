import { describe, expect, it } from 'vitest'
import { listPendingGroups, PENDING_GROUPS_PER_LOCALE } from '../../../src/core/pending-groups.js'
import { createGroupId } from '../../../src/utils/identity.js'

const pending = (locale: string, count: number) => Array.from({ length: count }, (_, index) => ({
  id: createGroupId('admin', ['items', index]), locale, reason: 'missing' as const,
}))

describe('listPendingGroups', () => {
  it('lists groups with namespace and dotted key', () => {
    expect(listPendingGroups([{ id: createGroupId('', ['nav', 'home']), locale: 'de', reason: 'missing' }]))
      .toEqual({ groups: [{ locale: 'de', namespace: '', key: 'nav.home', reason: 'missing' }], omitted: {} })
  })

  it('caps each locale separately and counts what it leaves out', () => {
    const result = listPendingGroups([...pending('de', PENDING_GROUPS_PER_LOCALE + 2), ...pending('fr', PENDING_GROUPS_PER_LOCALE)])
    expect(result.groups.filter(group => group.locale === 'de')).toHaveLength(PENDING_GROUPS_PER_LOCALE)
    expect(result.groups.filter(group => group.locale === 'fr')).toHaveLength(PENDING_GROUPS_PER_LOCALE)
    expect(result.groups.at(PENDING_GROUPS_PER_LOCALE - 1)?.key).toBe(`items.${PENDING_GROUPS_PER_LOCALE - 1}`)
    expect(result.omitted).toEqual({ de: 2 })
  })
})
