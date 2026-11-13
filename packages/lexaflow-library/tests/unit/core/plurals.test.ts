import { describe, expect, it } from 'vitest'
import { expectedForms, integerPluralForms, pipePluralForms, pipePluralTarget, pluralRulesFor, requiredPluralForms } from '../../../src/core/plurals.js'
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

describe('decimal plural forms', () => {
  it.each([
    ['cs', ['one', 'few', 'many', 'other']],
    ['pl', ['one', 'few', 'many', 'other']],
    ['ru', ['one', 'few', 'many', 'other']],
    ['sk', ['one', 'few', 'many', 'other']],
    ['de', ['one', 'other']],
    ['fr', ['one', 'other']],
  ] as const)('%s has the forms %j with cldr decimals', (locale, forms) => {
    expect(pipePluralForms(locale, 'cldr')).toEqual(forms)
  })

  it('keeps the integer forms with last decimals', () => {
    expect(pipePluralForms('cs')).toEqual(['one', 'few', 'other'])
    expect(pipePluralForms('pl', 'last')).toEqual(['one', 'few', 'many'])
  })

  it('maps a source to the decimal forms of the target', () => {
    expect(pipePluralTarget(2, { mode: 'cldr', sourceLocale: 'de', targetLocale: 'cs', decimals: 'cldr' }))
      .toEqual({ forms: 4, categories: ['one', 'few', 'many', 'other'] })
    expect(pipePluralTarget(3, { mode: 'cldr', sourceLocale: 'de', targetLocale: 'ru', decimals: 'cldr' }))
      .toEqual({ forms: 5, categories: ['zero', 'one', 'few', 'many', 'other'] })
  })
})

describe('pluralRulesFor', () => {
  const counts = [0, 1, 2, 5, 1.5, 0.5]
  const rules = pluralRulesFor(['cs', 'pl', 'ru', 'sk'])

  it.each(['cs', 'pl', 'ru', 'sk'])('%s: the index points to the form of the CLDR category', (locale) => {
    const forms = pipePluralForms(locale, 'cldr')
    const select = new Intl.PluralRules(locale)
    for (const count of counts) {
      expect([count, forms[rules[locale]!(count, forms.length)]]).toEqual([count, select.select(count)])
    }
  })

  it('selects the expected forms for Czech and Polish', () => {
    expect(counts.map(count => rules.cs!(count, 4))).toEqual([3, 0, 1, 3, 2, 2])
    expect(counts.map(count => rules.pl!(count, 4))).toEqual([2, 0, 1, 2, 3, 3])
  })

  it('uses a leading zero form for 0 and clamps to the available forms', () => {
    const forms = ['zero', 'one', 'few', 'many', 'other'] as const
    for (const count of counts) {
      const index = rules.ru!(count, 5)
      expect(forms[index]).toBe(count === 0 ? 'zero' : new Intl.PluralRules('ru').select(count))
    }
    expect(rules.cs!(1.5, 2)).toBe(1)
  })

  it('follows per-locale overrides', () => {
    const custom = pluralRulesFor(['cs'], { cs: ['one', 'other'] })
    expect(custom.cs!(1, 2)).toBe(0)
    expect(custom.cs!(3, 2)).toBe(1)
  })
})

describe('plural-rules entry', () => {
  it('exports the browser-safe helpers', async () => {
    const entry = await import('../../../src/plural-rules.js')
    expect(entry.pluralRulesFor(['pl']).pl!(1.5, 4)).toBe(3)
    expect(entry.pipePluralForms('pl', 'cldr')).toHaveLength(4)
  })
})
