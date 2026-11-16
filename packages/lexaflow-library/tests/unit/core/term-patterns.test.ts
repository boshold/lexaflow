import { describe, expect, it } from 'vitest'
import { containsInflected, identityTermPatterns, inflectedTermPattern, wholeTermPattern } from '../../../src/core/term-patterns.js'
import { containsWholeTerm, filterGlossary } from '../../../src/adapters/ai/glossary.js'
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

  it.each([
    { text: 'Zwei Kerben', term: 'Kerbe', found: true },
    { text: 'Die Kerbes Rand', term: 'Kerbe', found: true },
    { text: 'Mit Lehrern', term: 'Lehrer', found: true },
    { text: 'Zwei Rednerinnen', term: 'Rednerin', found: true },
    { text: 'Des Herzens', term: 'Herz', found: true },
    { text: 'Die Kerbung', term: 'Kerbe', found: false },
    { text: 'Ein Kerbholz', term: 'Kerbe', found: false },
    { text: 'Zwei Schlösser', term: 'Schloss', found: false },
    { text: 'Viele Äste', term: 'Ast', found: false },
    { text: 'Des Astes', term: 'Ast', found: true },
    { text: 'Die Asterix', term: 'Ast', found: false },
    { text: 'Ein Ast', term: 'Ast', found: true },
  ])('German keeps the word and takes only its endings: $term in "$text"', ({ text, term, found }) => {
    expect(containsInflected(text, term, 'de')).toBe(found)
  })

  it.each([
    { text: 'Bez sýru', term: 'sýr', locale: 'cs' },
    { text: 'So sýrom', term: 'sýr', locale: 'sk' },
    { text: 'Для сада', term: 'сад', locale: 'ru' },
    { text: 'Bez kota', term: 'kot', locale: 'pl' },
    { text: 'Gölü', term: 'göl', locale: 'tr' },
    { text: 'Two foxes', term: 'fox', locale: 'en' },
    { text: 'Les nids', term: 'nid', locale: 'fr' },
  ])('a target term of three letters may take an ending: $term in "$text" ($locale)', ({ text, term, locale }) => {
    expect(containsInflected(text, term, locale)).toBe(true)
  })
})

