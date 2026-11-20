import { describe, expect, it } from 'vitest'
import { localeListFor, severitiesFor, severityFor } from '../../../src/core/locale-list.js'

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
