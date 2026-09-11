import { describe, expect, it } from 'vitest'
import { expectedForms, requiredPluralForms } from '../../../src/core/plurals.js'
import type { TranslationEntry } from '../../../src/types/entry.js'

function entry(overrides: Partial<TranslationEntry> = {}): TranslationEntry {
  return {
    key: 'items',
    baseKey: 'items',
    namespace: 'common',
    value: '{{count}} items',
    pluralForm: 'other',
    ...overrides,
  }
}

describe('requiredPluralForms', () => {
  it.each([
    ['en', ['one', 'other']],
    ['pl', ['one', 'few', 'many', 'other']],
    ['ar', ['zero', 'one', 'two', 'few', 'many', 'other']],
    ['ja', ['other']],
    ['fr', ['one', 'many', 'other']],
  ])('returns CLDR categories for %s', (locale, forms) => {
    expect(requiredPluralForms(locale)).toEqual(forms)
  })
})

describe('expectedForms', () => {
  it('adds missing target forms from other', () => {
    const entries = [
      entry({ value: 'One item', pluralForm: 'one' }),
      entry(),
      entry({ key: 'hello', baseKey: 'hello', value: 'Hello', pluralForm: undefined }),
    ]

    expect(expectedForms(entries, 'pl')).toEqual([
      ...entries,
      entry({ pluralForm: 'few', generated: true }),
      entry({ pluralForm: 'many', generated: true }),
    ])
  })

  it('expands plural variants independently', () => {
    const entries = [
      entry({ contextVariant: 'female' }),
      entry({ contextVariant: 'male', value: 'other male' }),
    ]
    const result = expectedForms(entries, 'en')

    expect(result.filter(item => item.generated)).toEqual([
      entry({ contextVariant: 'female', pluralForm: 'one', generated: true }),
      entry({ contextVariant: 'male', value: 'other male', pluralForm: 'one', generated: true }),
    ])
  })

  it('does not expand plural groups without other', () => {
    const entries = [entry({ value: 'One item', pluralForm: 'one' })]
    expect(expectedForms(entries, 'pl')).toEqual(entries)
  })
})
