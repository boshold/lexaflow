import { describe, expect, it } from 'vitest'
import { localeListFor, severitiesFor, severityFor, validateTargetLocales } from '../../../src/core/locale-list.js'

describe('localeListFor', () => {
  it('returns nothing without a list, a plain list as is, and wildcard plus own entries of a map', () => {
    expect(localeListFor(undefined, 'de')).toEqual([])
    expect(localeListFor(['API'], 'de')).toEqual(['API'])
    expect(localeListFor({ '*': ['API'], 'de': ['GmbH'], 'fr': ['SARL'] }, 'de')).toEqual(['API', 'GmbH'])
    expect(localeListFor({ de: ['GmbH'] }, 'de')).toEqual(['GmbH'])
    expect(localeListFor({ '*': ['API'] }, 'de')).toEqual(['API'])
  })
})

describe('severityFor', () => {
  it('prefers the locale entry over the wildcard and leaves defaults out', () => {
    const qa = { severity: { length: { '*': 'warning', 'ja': 'off' }, quotes: 'error' } } as const
    expect(severityFor(qa, 'length', 'ja')).toBe('off')
    expect(severityFor(qa, 'length', 'de')).toBe('warning')
    expect(severityFor(qa, 'quotes', 'de')).toBe('error')
    expect(severityFor(qa, 'script', 'de')).toBeUndefined()
    expect(severitiesFor(qa, 'ja')).toEqual({ length: 'off', quotes: 'error' })
  })
})

describe('validateTargetLocales', () => {
  it('preserves empty selections and rejects every unknown target in a mixed selection', () => {
    for (const selection of [undefined, [], ['de']]) {
      expect(() => validateTargetLocales('translate', selection, ['de'])).not.toThrow()
    }
    expect(() => validateTargetLocales('translate', [''], ['de'])).toThrow('translate: not a target locale: ""')
    expect(() => validateTargetLocales('translate', ['pl', 'de', 'ja'], ['de']))
      .toThrow('translate: not a target locale: pl, ja')
  })

  it('reports a usage error for malformed JavaScript API inputs', () => {
    for (const selection of ['de', null, [42]]) {
      expect(() => validateTargetLocales('translate', selection, ['de']))
        .toThrow('translate: locales must be a list of nonempty locale names')
    }
  })
})
