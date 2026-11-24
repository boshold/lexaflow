import { describe, expect, it, vi } from 'vitest'
import { containsInflected, identityTermPatterns, inflectedTermPattern, termFormPattern, termFormSpans, wholeTermPattern } from '../../../src/core/term-patterns.js'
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

  it.each([
    { text: 'Свежий мед', term: 'мёд', locale: 'ru', found: true },
    { text: 'Свежий мёд', term: 'мед', locale: 'ru', found: true },
    { text: 'Зелёный чай', term: 'зеленый чай', locale: 'ru', found: true },
    { text: 'Свежий лёд', term: 'мёд', locale: 'ru', found: false },
  ])('Cyrillic е and ё match each other: $term in "$text"', ({ text, term, locale, found }) => {
    expect(containsInflected(text, term, locale)).toBe(found)
  })

  it.each([
    { text: 'Посылка доставлена', term: 'доставить', locale: 'ru', found: true },
    { text: 'Гость обижен', term: 'обидеть', locale: 'ru', found: true },
    { text: 'Счёт оплачен', term: 'оплатить', locale: 'ru', found: true },
    { text: 'Deštník vrácen', term: 'vrátit', locale: 'cs', found: true },
    { text: 'Balík doručený', term: 'doručiť', locale: 'sk', found: true },
    { text: 'Rachunek zapłacony', term: 'zapłacić', locale: 'pl', found: true },
    { text: 'Посилку доставлено', term: 'доставити', locale: 'uk', found: true },
    { text: 'Посылка потеряна', term: 'доставить', locale: 'ru', found: false },
    { text: 'Достану посылку', term: 'доставить', locale: 'ru', found: false },
    { text: 'Deštník vrácen', term: 'vrátit', locale: 'en', found: false },
    { text: 'Byl jednou', term: 'bít', locale: 'cs', found: false },
  ])('a Slavic infinitive matches its participles: $term in "$text" ($locale)', ({ text, term, locale, found }) => {
    expect(containsInflected(text, term, locale)).toBe(found)
  })

  it.each([
    ['ru', 'кот', 'КТ'],
    ['ru', 'мост', 'мот'],
    ['ru', 'линия', 'линя'],
    ['cs', 'vrátit', 'vránu'],
  ])('keeps required letters in %s term %s', (locale, term, unrelated) => {
    expect(containsInflected(unrelated, term, locale)).toBe(false)
  })

  it.each([
    { text: 'Pagina vaporului', term: 'vapor', found: true },
    { text: 'Fluxul comenzilor', term: 'flux', found: true },
    { text: 'Un vaporizator nou', term: 'vapor', found: false },
  ])('a Romanian term takes the enclitic article: $term in "$text"', ({ text, term, found }) => {
    expect(containsInflected(text, term, 'ro')).toBe(found)
  })
})

describe('term form patterns', () => {
  const matches = (text: string, form: string) => termFormSpans(text, form, 'de').map(span => text.slice(span.start, span.end))

  it.each([
    ['Das Rathaus und das Haus', '*haus', ['Rathaus']],
    ['Rathaus, Rat, Rate und Rente', 'Rat*', ['Rathaus', 'Rat', 'Rate']],
    ['Rat und Rate und Raten', 'Rat', ['Rat']],
    ['Konto und Kontos', 'Konto', ['Konto', 'Kontos']],
    ['Kontos öffnen', 'Konto öffnen', ['Kontos öffnen']],
  ])('%s with form %s', (text, form, expected) => {
    expect(matches(text, form)).toEqual(expected)
  })

  it('treats a standalone asterisk as punctuation', () => {
    expect(termFormSpans('key * value', '*', 'de')).toEqual([{ start: 4, end: 5 }])
  })

  it('reports spans and has no pattern for an empty form', () => {
    expect(termFormSpans('Das Rathaus', '*haus', 'de')).toEqual([{ start: 4, end: 11 }])
    expect(termFormPattern('  ', 'de')).toBeNull()
    expect(termFormSpans('Text', '', 'de')).toEqual([])
  })
})

describe('glossary pattern boundaries', () => {
  it('matches escaped punctuation literally across every occurrence', () => {
    const glossary = { ' C++ ': ' C++ ', ' ': ' ', '.NET': '.NET', Java: 'Kaffee' }
    const patterns = identityTermPatterns(glossary, (term, translation) => term === translation)
    const text = 'C++ c++ XC++ C+ C++7 .NET X.NET _C++'
    expect(patterns.map(pattern => [...text.matchAll(pattern)].map(match => match[0])))
      .toEqual([['C++', 'c++'], ['.NET']])
  })

  it('treats whitespace runs as a single separator in a term note', () => {
    const text = 'Kontos  öffnen; Konto\töffnen'
    expect(termFormSpans(text, '  Konto   öffnen  ', 'de')).toEqual([
      { start: 0, end: 14 }, { start: 16, end: 28 },
    ])
    expect(containsInflected(text, '  Konto   öffnen  ', 'de')).toBe(true)
    expect(containsInflected(text, '  ', 'de')).toBe(false)
  })

  it('uses the short-term suffix limit, including for agglutinative languages', () => {
    expect(containsInflected('gölabc', 'göl', 'tr')).toBe(true)
    expect(containsInflected('gölabcd', 'göl', 'tr')).toBe(false)
    expect(containsInflected('kurtabcdefgh', 'kurt', 'tr')).toBe(true)
    expect(containsInflected('kurtabcdefghi', 'kurt', 'tr')).toBe(false)
  })

  it('recognizes a Russian participle without allowing its nonalternating stem consonant to change', () => {
    expect(containsInflected('Заменённый модуль', 'заменить', 'ru')).toBe(true)
    expect(containsInflected('Замеченный модуль', 'заменить', 'ru')).toBe(false)
  })

  it.each(['whole term', 'term form'] as const)('bounds the %s pattern cache over a large glossary', async kind => {
    vi.resetModules()
    const { wholeTermPattern, termFormPattern } = await import('../../../src/core/term-patterns.js')
    const build = kind === 'whole term' ? wholeTermPattern : (form: string) => termFormPattern(form, 'de')
    const first = build('entry')
    for (let index = 1; index < 10_000; index++) build(`term${index}`)
    expect(build('entry')).toBe(first)
    build('overflow')
    const refreshed = build('entry')
    expect(refreshed).not.toBe(first)
    expect(refreshed).toEqual(first)
    expect(build('entry')).toBe(refreshed)
  })
})
