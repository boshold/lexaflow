import { describe, expect, it } from 'vitest'
import { expectedForms, integerPluralForms, pipePluralTarget, requiredPluralForms } from '../../../src/core/plurals.js'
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

describe('integerPluralForms', () => {
  it.each([
    ['pl', ['one', 'few', 'many']],
    ['ru', ['one', 'few', 'many']],
    ['uk', ['one', 'few', 'many']],
    ['cs', ['one', 'few', 'other']],
    ['sk', ['one', 'few', 'other']],
    ['en', ['one', 'other']],
    ['de', ['one', 'other']],
    ['es', ['one', 'other']],
    ['fr', ['one', 'other']],
  ])('%s: categories reached by integers, without decimal-only ones', (locale, forms) => {
    expect(integerPluralForms(locale)).toEqual(forms)
  })

  it('differs from pluralCategories for locales with decimal-only categories', () => {
    expect(requiredPluralForms('cs')).toEqual(['one', 'few', 'many', 'other'])
    expect(requiredPluralForms('pl')).toEqual(['one', 'few', 'many', 'other'])
  })
})

describe('pipePluralTarget', () => {
  const cldr = (targetLocale: string, overrides?: Record<string, Array<'zero' | 'one' | 'two' | 'few' | 'many' | 'other'>>) =>
    ({ mode: 'cldr' as const, sourceLocale: 'de', targetLocale, ...(overrides ? { overrides } : {}) })

  it('keeps the source count in source mode', () => {
    expect(pipePluralTarget(2, { mode: 'source', sourceLocale: 'de', targetLocale: 'pl' })).toEqual({ forms: 2 })
    expect(pipePluralTarget(3, { mode: 'source', sourceLocale: 'de', targetLocale: 'ru' })).toEqual({ forms: 3 })
  })

  it.each([
    ['pl', ['one', 'few', 'many']],
    ['ru', ['one', 'few', 'many']],
    ['cs', ['one', 'few', 'other']],
    ['en', ['one', 'other']],
  ])('maps a 2-form source to the %s categories', (locale, categories) => {
    expect(pipePluralTarget(2, cldr(locale))).toEqual({ forms: categories.length, categories })
  })

  it('keeps a leading zero form of a 3-form source first', () => {
    expect(pipePluralTarget(3, cldr('ru'))).toEqual({ forms: 4, categories: ['zero', 'one', 'few', 'many'] })
    expect(pipePluralTarget(3, cldr('en'))).toEqual({ forms: 3, categories: ['zero', 'one', 'other'] })
  })

  it('uses a configured form list instead of the derived one', () => {
    expect(pipePluralTarget(2, cldr('cs', { cs: ['one', 'few', 'many', 'other'] })))
      .toEqual({ forms: 4, categories: ['one', 'few', 'many', 'other'] })
    expect(pipePluralTarget(2, cldr('ru', { de: ['one', 'other', 'many'] }))).toEqual({ forms: 2 })
  })

  it('leaves single values and unknown form counts alone', () => {
    expect(pipePluralTarget(1, cldr('pl'))).toEqual({ forms: 1 })
    expect(pipePluralTarget(5, cldr('pl'))).toEqual({ forms: 5 })
  })
})
