import { describe, it, expect } from 'vitest'
import { compositeKey, entryId } from '../../../src/utils/composite-key.js'
import type { TranslationEntry } from '../../../src/types/entry.js'

function entry(overrides: Partial<TranslationEntry>): TranslationEntry {
  return {
    key: 'hello',
    namespace: 'common',
    value: 'Hello',
    baseKey: 'hello',
    ...overrides,
  }
}

describe('compositeKey', () => {
  it('joins namespace and key', () => {
    expect(compositeKey('common', 'nav.home')).toBe('common::nav.home')
  })
})

describe('entryId', () => {
  it('ends in "::::" for an entry without forms', () => {
    expect(entryId(entry({ key: 'hello' }))).toBe('common::hello::::')
  })

  it('includes the plural form', () => {
    expect(entryId(entry({ key: 'cart.items', pluralForm: 'few' }))).toBe(
      'common::cart.items::few::',
    )
  })

  it('includes the context variant', () => {
    expect(entryId(entry({ key: 'greeting', contextVariant: 'female' }))).toBe(
      'common::greeting::::female',
    )
  })

  it('includes both plural form and context variant', () => {
    expect(
      entryId(entry({ key: 'greeting', pluralForm: 'one', contextVariant: 'female' })),
    ).toBe('common::greeting::one::female')
  })

  it('distinguishes plural forms of the same key', () => {
    const one = entryId(entry({ key: 'cart.items', pluralForm: 'one' }))
    const other = entryId(entry({ key: 'cart.items', pluralForm: 'other' }))
    expect(one).not.toBe(other)
  })
})
