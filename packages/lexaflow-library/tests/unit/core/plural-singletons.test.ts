import { describe, expect, it } from 'vitest'
import { createI18n } from 'vue-i18n'
import { pipePluralForms, pluralRuleForProfile, pluralRulesFor, resolvePluralProfile, singletonMagnitudeForProfile } from '../../../src/core/plural-profile.js'
import type { ResolvedPluralProfile } from '../../../src/core/plural-profile.js'
import type { PluralForm } from '../../../src/types/entry.js'

function profile(locale: string, categories = pipePluralForms(locale, 'cldr'), decimals: 'last' | 'cldr' = 'cldr'): ResolvedPluralProfile {
  return resolvePluralProfile({ sourceForms: categories.length, sourceCategories: categories }, {
    mode: 'cldr', sourceLocale: locale, targetLocale: locale, overrides: { [locale]: categories }, decimals,
  })
}

describe('singleton category precision', () => {
  it.each(['en', 'de', 'cs', 'sk', 'en-US', 'cs-CZ'])('%s preserves fractional cardinal routing without rounding', (locale) => {
    const resolved = profile(locale)
    const rule = pluralRuleForProfile(resolved)
    const expected: PluralForm = locale.startsWith('cs') || locale.startsWith('sk') ? 'many' : 'other'
    for (const count of [Number.MIN_VALUE, 0.0001, 1 - Number.EPSILON, 1 + Number.EPSILON, 0.9999, 1.0001, 2.0001, 3.0001, 4.0001, -1.0001, -2.0001, -3.0001]) {
      expect(resolved.categories?.[rule(count, resolved.forms)]).toBe(expected)
    }
    expect(resolved.categories?.[rule(1, resolved.forms)]).toBe('one')
    expect(resolved.categories?.[rule(-1, resolved.forms)]).toBe('one')
  })

  it('keeps Arabic singleton magnitudes exact even near zero and two', () => {
    const resolved = profile('ar')
    const rule = pluralRuleForProfile(resolved)
    for (const count of [Number.MIN_VALUE, 0.0001, 0.9999, 1.0001, 2 - Number.EPSILON, 2 + Number.EPSILON * 2, 2.0001, 3.0001, 10.0001, 11.0001, -2.0001, -3.0001]) {
      expect(resolved.categories?.[rule(count, resolved.forms)]).toBe('other')
    }
    expect([0, 1, 2, -1, -2].map(count => resolved.categories?.[rule(count, resolved.forms)]))
      .toEqual(['zero', 'one', 'two', 'one', 'two'])
  })

  it('applies configured category fallback after correcting a rounded category', () => {
    const resolved = profile('cs', ['zero', 'one', 'few', 'other'], 'last')
    const rule = pluralRuleForProfile(resolved)
    expect(rule(1.0001, resolved.forms)).toBe(3)
    expect(rule(0, resolved.forms)).toBe(0)
    expect(rule(1, resolved.forms)).toBe(1)
    expect(singletonMagnitudeForProfile(resolved, 1, resolved.forms)).toBe(1)
  })

  it('preserves unrelated locale routing', () => {
    for (const locale of ['fr', 'ru', 'lv']) {
      const resolved = profile(locale)
      const rule = pluralRuleForProfile(resolved)
      const native = new Intl.PluralRules(locale)
      for (const count of [0, 0.0001, 1.0001, 2.0001, 11, 21, 101]) {
        const expected = resolved.categories?.indexOf(native.select(count)) ?? -1
        expect(rule(count, resolved.forms)).toBe(expected === -1 ? resolved.forms - 1 : expected)
      }
    }
  })

  it('uses the same correction through the browser entry and Vue rendering', () => {
    const rules = pluralRulesFor(['en', 'ar', 'cs'])
    const i18n = createI18n({
      legacy: false,
      locale: 'en',
      messages: {
        en: { files: 'single | {count} files' },
        ar: { files: 'zero | one | two | few | many | other' },
        cs: { files: 'one | few | many | other' },
      },
      pluralRules: rules,
      missingWarn: false,
      fallbackWarn: false,
    })
    try {
      expect(i18n.global.t('files', 1)).toBe('single')
      expect(i18n.global.t('files', 1.0001)).toBe('1.0001 files')
      i18n.global.locale.value = 'ar'
      expect(i18n.global.t('files', Number.MIN_VALUE)).toBe('other')
      expect(i18n.global.t('files', 2.0001)).toBe('other')
      expect(i18n.global.t('files', 3.0001)).toBe('other')
      i18n.global.locale.value = 'cs'
      expect(i18n.global.t('files', -1.0001)).toBe('many')
      expect(i18n.global.t('files', 2.0001)).toBe('many')
      expect(i18n.global.t('files', Number.MIN_VALUE)).toBe('many')
    } finally {
      i18n.dispose()
    }
  })
})

describe('singleton runtime slot proof', () => {
  it.each(['en', 'de', 'cs', 'sk', 'en-US'])('%s proves its non-final one slot', (locale) => {
    const resolved = profile(locale)
    expect(singletonMagnitudeForProfile(resolved, 0, resolved.forms)).toBe(1)
  })

  it('proves native Arabic zero, one and two after precision correction', () => {
    const resolved = profile('ar')
    expect(Array.from({ length: resolved.forms }, (_, index) => singletonMagnitudeForProfile(resolved, index, resolved.forms)))
      .toEqual([0, 1, 2, undefined, undefined, undefined])
  })

  it('proves an authored zero slot without native zero and a separate runtime extra-zero layout', () => {
    const explicit = profile('en', ['zero', 'one', 'other'])
    expect(singletonMagnitudeForProfile(explicit, 0, 3)).toBe(0)
    expect(singletonMagnitudeForProfile(explicit, 1, 3)).toBe(1)
    const extra = profile('en')
    expect(singletonMagnitudeForProfile(extra, 0, 3)).toBe(0)
    expect(singletonMagnitudeForProfile(extra, 1, 3)).toBe(1)
  })

  it('does not confuse native recurring zero with a separate exact-zero slot', () => {
    const native = profile('lv')
    expect(singletonMagnitudeForProfile(native, 0, native.forms)).toBeUndefined()
    const separate = profile('lv', ['one', 'other'])
    expect(singletonMagnitudeForProfile(separate, 0, 3)).toBe(0)
    expect(pluralRuleForProfile(separate)(10, 3)).toBe(2)
  })

  it('fails closed for recurring or unproven native categories', () => {
    for (const locale of ['ru', 'lv', 'fr', 'pt', 'uk', 'da', 'qaa']) {
      const resolved = profile(locale)
      for (let index = 0; index < resolved.forms; index++) {
        expect(singletonMagnitudeForProfile(resolved, index, resolved.forms)).toBeUndefined()
      }
    }
  })

  const added = ['it', 'es', 'nl', 'sv', 'nb', 'fi', 'el', 'hu', 'tr', 'ro', 'pl', 'ca', 'bg']
  it.each(added)('%s: CLDR one selects only the integer 1', (locale) => {
    const rules = new Intl.PluralRules(locale)
    expect(Array.from({ length: 10_001 }, (_, count) => count).filter(count => rules.select(count) === 'one')).toEqual([1])
    for (const count of [0.5, 1.5, 1.25, 2.5, 10.1]) expect(rules.select(count)).not.toBe('one')
  })

  it.each(added)('%s proves the one slot and routes fractions near 1 by their CLDR category', (locale) => {
    const resolved = profile(locale)
    const one = resolved.categories?.indexOf('one') ?? -1
    expect(one).toBeGreaterThanOrEqual(0)
    for (let index = 0; index < resolved.forms; index++) {
      expect(singletonMagnitudeForProfile(resolved, index, resolved.forms)).toBe(index === one ? 1 : undefined)
    }
    const rule = pluralRuleForProfile(resolved)
    const fraction: PluralForm = locale === 'ro' ? 'few' : 'other'
    for (const count of [1.0001, 0.9999, 1 + Number.EPSILON, 2.0001, -1.0001]) expect(resolved.categories?.[rule(count, resolved.forms)]).toBe(fraction)
    expect(resolved.categories?.[rule(1, resolved.forms)]).toBe('one')
  })

  it('rejects final, collapsed, clamped, source and malformed profile slots', () => {
    const resolved = profile('en')
    expect(singletonMagnitudeForProfile(profile('en', ['other', 'one']), 1, 2)).toBeUndefined()
    expect(singletonMagnitudeForProfile(resolved, 0, 1)).toBeUndefined()
    expect(singletonMagnitudeForProfile(resolved, 0, 4)).toBeUndefined()
    expect(singletonMagnitudeForProfile(resolved, 0.5, 2)).toBeUndefined()
    expect(singletonMagnitudeForProfile({ ...resolved, mode: 'source' }, 0, 2)).toBeUndefined()
    expect(singletonMagnitudeForProfile({ ...resolved, leadingZero: true }, 0, 2)).toBeUndefined()
    expect(singletonMagnitudeForProfile({ ...resolved, forms: 3 }, 0, 2)).toBeUndefined()
    expect(singletonMagnitudeForProfile({ ...resolved, forms: 3, categories: ['one', 'one', 'other'] }, 0, 3)).toBeUndefined()
    expect(singletonMagnitudeForProfile({ ...resolved, categories: [] }, 0, 2)).toBeUndefined()
  })

  it('never grants a final fallback even when its label is a singleton category', () => {
    const resolved = profile('ar', ['zero', 'two', 'one'])
    expect(singletonMagnitudeForProfile(resolved, 0, 3)).toBe(0)
    expect(singletonMagnitudeForProfile(resolved, 1, 3)).toBe(2)
    expect(singletonMagnitudeForProfile(resolved, 2, 3)).toBeUndefined()
    expect(pluralRuleForProfile(resolved)(20, 3)).toBe(2)
  })

  it('fails closed on malformed locale strings without changing runtime construction', () => {
    const resolved = profile('en')
    for (const locale of ['en_US', '']) {
      const malformed = { ...resolved, locale }
      expect(singletonMagnitudeForProfile(malformed, 0, 2)).toBeUndefined()
      expect(singletonMagnitudeForProfile(malformed, 0, 3)).toBeUndefined()
      expect(() => pluralRuleForProfile(malformed)).toThrow(RangeError)
    }
  })

  it('keeps every returned magnitude unique across representative boundary choices', () => {
    const counts = [0, Number.MIN_VALUE, 0.0001, 0.5, 1 - Number.EPSILON, 1, -1, 1 + Number.EPSILON, 1.0001, 2, -2, 2.0001, 3.0001, -3.0001, 5, 10, 11, 21, 101, Number.NaN, Number.POSITIVE_INFINITY]
    for (const locale of ['en', 'de', 'cs', 'sk', 'ar', 'ru', 'lv', 'fr']) {
      const resolved = profile(locale)
      const rule = pluralRuleForProfile(resolved)
      for (let index = 0; index < resolved.forms; index++) {
        const magnitude = singletonMagnitudeForProfile(resolved, index, resolved.forms)
        if (magnitude === undefined) continue
        for (const count of counts) {
          if (rule(count, resolved.forms) === index) expect(Math.abs(count)).toBe(magnitude)
        }
      }
    }
  })
})
