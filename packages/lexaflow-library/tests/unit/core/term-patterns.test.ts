import { describe, expect, it } from 'vitest'
import { identityTermPatterns, inflectedTermPattern, wholeTermPattern } from '../../../src/core/term-patterns.js'
import { containsWholeTerm, filterGlossary } from '../../../src/adapters/ai/glossary.js'
import { containsInflected } from '../../../src/core/qa.js'
import { detectEcho } from '../../../src/core/echo.js'

describe('term patterns', () => {
  it('builds each whole-term and inflected pattern once per term', () => {
    expect(wholeTermPattern('Kran')).toBe(wholeTermPattern('Kran'))
    expect(wholeTermPattern('Kran')).not.toBe(wholeTermPattern('kran'))
    const word = (value: string): string => value
    expect(inflectedTermPattern('grúa torre', word)).toBe(inflectedTermPattern('grúa torre', word))
    expect(inflectedTermPattern('  ', word)).toBeUndefined()
  })

  it('builds the identity patterns once per glossary object', () => {
    const glossary = { IBAN: 'IBAN', Kran: 'grúa' }
    const same = (term: string, translation: string): boolean => term === translation
    const patterns = identityTermPatterns(glossary, same)
    expect(patterns).toHaveLength(1)
    expect(identityTermPatterns(glossary, same)).toBe(patterns)
  })

  it('caches inflected patterns per language group', () => {
    expect(containsInflected('Sipariş numarasından', 'sipariş numarası', 'tr')).toBe(true)
    expect(containsInflected('Sipariş numarasından', 'sipariş numarası', 'es')).toBe(false)
    expect(containsInflected('Sipariş numarasından', 'sipariş numarası', 'tr')).toBe(true)
  })

  it('gives the same results on repeated calls, also for the global echo patterns', () => {
    const glossary = { de: { Kran: 'Kran' } }
    for (let round = 0; round < 3; round++) {
      expect(containsWholeTerm('Kran öffnen', 'kran')).toBe(true)
      expect(containsWholeTerm('Kranführer', 'Kran')).toBe(false)
      expect(containsInflected('Grúas abiertas', 'grúa', 'es')).toBe(true)
      expect(filterGlossary({ es: { Kran: 'grúa', Gabel: 'horquilla' } }, 'es', ['Kran heben'])).toEqual({ Kran: 'grúa' })
      const options = { sourceLocale: 'en', targetLocale: 'de', threshold: 1, allowlist: [], glossary: glossary.de, rawSource: '' }
      expect(detectEcho('Kran Kran list', 'Kran Kran Liste', options)).toBeUndefined()
      expect(detectEcho('Kran service order', 'Kran service order', options)).toEqual({ kind: 'exact' })
    }
  })
})
