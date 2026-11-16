import { describe, expect, it } from 'vitest'
import { expectedForms, integerPluralForms, isCountMessage, oneFormCountMessages, pipePluralForms, pipePluralTarget, pluralRuleForProfile, pluralRulesFor, requiredPluralForms, resolvePluralProfile } from '../../../src/core/plurals.js'
import type { CountMessageScope } from '../../../src/core/plurals.js'
import { emptyLock } from '../../../src/lock/manager.js'
import type { LexaflowConfig } from '../../../src/types/config.js'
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
    expect(pipePluralTarget(2, { mode: 'source', sourceLocale: 'cs', targetLocale: 'pl' })).toEqual({ forms: 2 })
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

  it('keeps legacy single values and unsupported opaque counts until grouped activation', () => {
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

describe('isCountMessage', () => {
  const formsOf = (locale: string): number => pipePluralForms(locale).length
  const base = { sourceForms: 1, placeholderNames: [], countVariables: ['count', 'n'], lockCount: false, existingForms: new Map<string, number>(), formsOf }

  it('is true for a source with pipe forms', () => {
    expect(isCountMessage({ ...base, sourceForms: 2 })).toBe(true)
  })

  it('is true for a one-form source with a count variable', () => {
    expect(isCountMessage({ ...base, placeholderNames: ['count'] })).toBe(true)
    expect(isCountMessage({ ...base, placeholderNames: ['name', 'n'] })).toBe(true)
  })

  it('is false for a one-form source with other placeholders only', () => {
    expect(isCountMessage({ ...base, placeholderNames: ['name'] })).toBe(false)
  })

  it('ignores count variables with countVariables []', () => {
    expect(isCountMessage({ ...base, placeholderNames: ['count'], countVariables: [] })).toBe(false)
  })

  it('is true when an existing translation has exactly its locale plural forms', () => {
    expect(isCountMessage({ ...base, existingForms: new Map([['en', 2]]) })).toBe(true)
    expect(isCountMessage({ ...base, existingForms: new Map([['cs', 3]]) })).toBe(true)
  })

  it('is false for an existing translation with another form count', () => {
    expect(isCountMessage({ ...base, existingForms: new Map([['cs', 2], ['en', 1]]) })).toBe(false)
    expect(isCountMessage({ ...base, existingForms: new Map([['ja', 1]]) })).toBe(false)
  })

  it('is true when the lock remembers a count message', () => {
    expect(isCountMessage({ ...base, lockCount: true })).toBe(true)
  })
})

describe('oneFormCountMessages', () => {
  const config = (output: Partial<LexaflowConfig['output']> = {}): CountMessageScope['config'] => ({
    targetLocales: ['en', 'cs'],
    interpolation: { prefix: '{', suffix: '}' },
    output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false, pipePlurals: 'cldr', ...output },
  })
  const vueOutput = { prefix: '{', suffix: '}', protectVueI18nSyntax: true, pipePlurals: true }
  const source = (key: string, value: string, overrides: Partial<TranslationEntry> = {}): TranslationEntry =>
    ({ key, baseKey: key, namespace: 'common', value, ...overrides })
  const id = (key: string): string => `common::${key}::::`
  const scope = (
    outputs: Record<string, Record<string, string>> = {},
    overrides: Partial<CountMessageScope> = {},
  ): CountMessageScope => ({
    config: config(),
    output: vueOutput,
    lock: emptyLock(),
    outputs: locale => new Map(Object.entries(outputs[locale] ?? {}).map(([key, value]) => [id(key), value])),
    ...overrides,
  })
  const entries = [
    source('selected', '{count} Dateien ausgewählt'),
    source('named', 'Hallo {name}'),
    source('literal', 'Vorlage {\'{count}\'}'),
    source('forms', 'Datei | Dateien'),
    source('attachments', 'Anhänge: {total}'),
  ]

  it('finds one-form sources with a count variable or an existing plural translation', () => {
    const ids = oneFormCountMessages(entries, scope({ en: { attachments: 'Attachment: {total} | Attachments: {total}' } }))
    expect([...ids].sort()).toEqual([id('attachments'), id('selected')])
  })

  it('reads the placeholder names from tokens, so a literal brace is not a count variable', () => {
    expect(oneFormCountMessages([source('literal', 'Vorlage {\'{count}\'}')], scope()).size).toBe(0)
  })

  it('does not count a stray pipe whose form count does not match the locale', () => {
    expect(oneFormCountMessages(entries, scope({ cs: { attachments: 'A {total} | B {total}' } })).has(id('attachments'))).toBe(false)
  })

  it('reads every configured target locale', () => {
    const read: string[] = []
    oneFormCountMessages([source('attachments', 'Anhänge: {total}')], scope({}, {
      outputs: (locale) => {
        read.push(locale)
        return new Map()
      },
    }))
    expect(read).toEqual(['en', 'cs'])
  })

  it('turns the count variable signal off with countVariables []', () => {
    expect(oneFormCountMessages(entries, scope({}, { config: config({ countVariables: [] }) })).size).toBe(0)
  })

  it('uses configured count variables', () => {
    expect([...oneFormCountMessages(entries, scope({}, { config: config({ countVariables: ['total'] }) }))]).toEqual([id('attachments')])
  })

  it('is empty for pipePlurals source, for formats without pipe plurals and for entries with pluralForm', () => {
    expect(oneFormCountMessages(entries, scope({}, { config: config({ pipePlurals: 'source' }) })).size).toBe(0)
    expect(oneFormCountMessages(entries, scope({}, { output: { prefix: '{', suffix: '}' } })).size).toBe(0)
    expect(oneFormCountMessages([source('items', '{count} Dateien', { pluralForm: 'other' })], scope()).size).toBe(0)
  })
})


describe('resolved plural profiles', () => {
  const sourceOptions = { mode: 'source', sourceLocale: 'cs', targetLocale: 'pl', decimals: 'last' } satisfies import('../../../src/core/plurals.js').PipePluralOptions

  it('keeps opaque Vue two/three-form source layouts independent of locale', () => {
    expect(resolvePluralProfile({ sourceForms: 2 }, sourceOptions)).toMatchObject({ forms: 2, categories: ['one', 'other'], sourceFormIndices: [0, 1] })
    expect(resolvePluralProfile({ sourceForms: 3 }, sourceOptions)).toMatchObject({ forms: 3, categories: ['zero', 'one', 'other'], sourceFormIndices: [0, 1, 2] })
    expect(resolvePluralProfile({ sourceForms: 1 }, sourceOptions)).toMatchObject({ forms: 1 })
  })

  it('normalizes named zero/other and one/other into distinguishable source profiles', () => {
    const options = { ...sourceOptions, sourceLocale: 'de' }
    expect(resolvePluralProfile({ sourceForms: 2, sourceCategories: ['zero', 'other'] }, options)).toMatchObject({ forms: 3, categories: ['zero', 'one', 'other'] })
    expect(resolvePluralProfile({ sourceForms: 2, sourceCategories: ['one', 'other'] }, options)).toMatchObject({ forms: 2, categories: ['one', 'other'] })
  })

  it('maps explicit CLDR categories independently of branch count', () => {
    const options = { ...sourceOptions, mode: 'cldr' } satisfies import('../../../src/core/plurals.js').PipePluralOptions
    expect(resolvePluralProfile({ sourceForms: 2, sourceCategories: ['zero', 'other'] }, options).categories).toEqual(['zero', 'one', 'few', 'many'])
    expect(resolvePluralProfile({ sourceForms: 3, sourceCategories: ['one', 'few', 'other'] }, options).categories).toEqual(['one', 'few', 'many'])
  })

  it('refuses unsupported opaque and named source-mode layouts with guidance', () => {
    expect(() => resolvePluralProfile({ sourceForms: 4 }, sourceOptions)).toThrow('one, two or three forms')
    expect(() => resolvePluralProfile({ sourceForms: 2, sourceCategories: ['two', 'other'] }, sourceOptions)).toThrow('use CLDR mode')
    expect(() => resolvePluralProfile({ sourceForms: 5 }, { ...sourceOptions, mode: 'cldr' })).toThrow('matching pluralForms override')
    expect(() => resolvePluralProfile({ sourceForms: 0 }, sourceOptions)).toThrow('positive integer')
    expect(() => resolvePluralProfile({ sourceForms: 2, sourceCategories: ['other'] }, sourceOptions)).toThrow('match the form count')
  })

  it('keeps zero first and the remaining configured category order', () => {
    const options = { ...sourceOptions, mode: 'cldr', overrides: { pl: ['many', 'zero', 'one', 'few'] } } satisfies import('../../../src/core/plurals.js').PipePluralOptions
    expect(resolvePluralProfile({ sourceForms: 2, sourceCategories: ['one', 'other'] }, options).categories).toEqual(['zero', 'many', 'one', 'few'])
    expect(pluralRulesFor(['pl'], options.overrides).pl?.(0, 4)).toBe(0)
    expect(options.overrides.pl).toEqual(['many', 'zero', 'one', 'few'])
  })

  it('falls back to the final actual form when an override omits a category, including leading zero', () => {
    const rule = pluralRulesFor(['cs'], { cs: ['one', 'other'] }).cs
    if (!rule) throw new Error('Missing Czech rule')
    expect(rule(3, 2)).toBe(1)
    expect(rule(3, 3)).toBe(2)
    expect(rule(0, 3)).toBe(0)
    for (const count of [0, 1, 2, 5, 22, 0.5, 1.5, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const length of [1, 2, 3, 4]) {
        const index = rule(count, length)
        expect(Number.isInteger(index)).toBe(true)
        expect(index).toBeGreaterThanOrEqual(0)
        expect(index).toBeLessThan(length)
      }
    }
    expect(() => rule(1, 0)).toThrow('positive integer')
  })

  it('treats a collapsed value as one form for every count', () => {
    const profile = resolvePluralProfile({ sourceForms: 2 }, sourceOptions)
    const rule = pluralRuleForProfile(profile)
    for (const count of [0, 1, 2, 5, 22, 0.5, 1.5]) expect(rule(count, 1)).toBe(0)
  })

  it('rejects empty, duplicate and invalid override categories', () => {
    expect(() => pluralRulesFor(['pl'], { pl: [] })).toThrow('nonempty')
    expect(() => pluralRulesFor(['pl'], { pl: ['one', 'one'] })).toThrow('unique')
  })
})
