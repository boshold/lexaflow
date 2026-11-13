import { describe, it, expect } from 'vitest'
import { merge } from '../../../src/core/merger.js'
import type { TranslatedEntry } from '../../../src/types/entry.js'

function translated(overrides: Partial<TranslatedEntry> & { key: string }): TranslatedEntry {
  return {
    namespace: 'common',
    value: 'source',
    baseKey: overrides.key,
    translatedValue: 'translated',
    targetLocale: 'de',
    ...overrides,
  }
}

describe('merge', () => {
  it('combines translated + unchanged entries', () => {
    const newlyTranslated = [translated({ key: 'a', translatedValue: 'A-de' })]
    const unchanged = [translated({ key: 'b', translatedValue: 'B-de' })]
    const result = merge(newlyTranslated, unchanged, { prune: false })
    expect(result).toHaveLength(2)
    expect(result.map((e) => e.key)).toEqual(['a', 'b'])
  })

  it('new translations override unchanged for same key', () => {
    const newlyTranslated = [translated({ key: 'a', translatedValue: 'new-A' })]
    const unchanged = [translated({ key: 'a', translatedValue: 'old-A' })]
    const result = merge(newlyTranslated, unchanged, { prune: false })
    expect(result).toHaveLength(1)
    expect(result[0]!.translatedValue).toBe('new-A')
  })

  it('sorts by key for deterministic output', () => {
    const entries = [
      translated({ key: 'z', translatedValue: 'Z' }),
      translated({ key: 'a', translatedValue: 'A' }),
      translated({ key: 'm', translatedValue: 'M' }),
    ]
    const result = merge(entries, [], { prune: false })
    expect(result.map((e) => e.key)).toEqual(['a', 'm', 'z'])
  })

  it('sorts in code-unit order like jsonsort, not localeCompare', () => {
    const entries = ['a_c', 'a.a', 'a.B'].map(key => translated({ key, translatedValue: key }))
    expect(merge(entries, [], { prune: false }).map(e => e.key)).toEqual(['a.B', 'a.a', 'a_c'])
  })

  it('handles empty inputs', () => {
    expect(merge([], [], { prune: false })).toEqual([])
  })

  it('prune excludes orphaned keys', () => {
    const newlyTranslated = [translated({ key: 'active', translatedValue: 'Aktiv' })]
    const unchanged = [
      translated({ key: 'old.removed', translatedValue: 'Alt' }),
      translated({ key: 'still.here', translatedValue: 'Hier' }),
    ]
    const result = merge(newlyTranslated, unchanged, {
      prune: true,
      orphanedKeys: ['common::old.removed::::'],
    })
    expect(result).toHaveLength(2)
    expect(result.map((e) => e.key)).toEqual(['active', 'still.here'])
    expect(result.find((e) => e.key === 'old.removed')).toBeUndefined()
  })

  it('prune=false keeps orphaned keys', () => {
    const unchanged = [translated({ key: 'old.removed', translatedValue: 'Alt' })]
    const result = merge([], unchanged, {
      prune: false,
      orphanedKeys: ['common::old.removed::::'],
    })
    expect(result).toHaveLength(1)
    expect(result[0]!.key).toBe('old.removed')
  })

  it('preserves plural/variant identity in dedup', () => {
    const entries = [
      translated({ key: 'items', pluralForm: 'one', translatedValue: '1 Stück' }),
      translated({ key: 'items', pluralForm: 'other', translatedValue: 'Stücke' }),
    ]
    const result = merge(entries, [], { prune: false })
    expect(result).toHaveLength(2)
  })

  it('prunes only the orphaned form', () => {
    const unchanged = [
      translated({ key: 'items', pluralForm: 'one' }),
      translated({ key: 'items', pluralForm: 'other' }),
    ]
    const result = merge([], unchanged, {
      prune: true,
      orphanedKeys: ['common::items::one::'],
    })

    expect(result).toEqual([expect.objectContaining({ pluralForm: 'other' })])
  })
})
