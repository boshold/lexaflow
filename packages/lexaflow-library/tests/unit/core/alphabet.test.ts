import { describe, expect, it } from 'vitest'
import { alphabetIssues, nativeLetter } from '../../../src/core/alphabet.js'

describe('alphabet selection', () => {
  it.each([
    ['de', 'aZäẞ', 'ëλ0!'],
    ['sr-Latn', 'aČđ', 'жβ1:'],
    ['sr-Cyrl', 'жβČ', '9-'],
    ['ja', '字βë', '4?'],
    ['zz-Latn', 'łβ字', '2;'],
  ])('recognizes native letters for %s', (locale, allowed, rejected) => {
    const accepts = nativeLetter(locale)
    for (const letter of allowed) expect(accepts(letter)).toBe(true)
    for (const letter of rejected) expect(accepts(letter)).toBe(false)
  })

  it.each([
    ['el', 'Καλημέρα Ϡ', 'Ϡ', 'Ϡ'],
    ['sr-Latn', 'Dobar dan Ъ žƟ', 'žƟ', 'Ɵ'],
  ])('selects the alphabet and its exclusions for %s', (locale, target, token, letter) => {
    expect(alphabetIssues('', target, locale, [])).toEqual([`letters outside the ${locale} alphabet: "${token}" (${letter})`])
  })

  it.each(['de-CH', 'de-Latn-ch', 'de-LI-u-co-phonebk'])('flags sharp S for region in %s', locale => {
    expect(alphabetIssues('', 'Straße', locale, [])).toEqual([`letters outside the ${locale} alphabet: "Straße" (ß)`])
  })

  it.each(['de', 'de-DE', 'de-x-ch', 'de-u-co-phonebk-x-li'])('ignores region lookalikes in %s', locale => {
    expect(alphabetIssues('', 'Straße', locale, [])).toEqual([])
  })

  it.each(['zz-Cyrl', 'zz-Grek', 'el-Cyrl', 'el-Arab', 'invalid_012'])('skips unsupported alphabets for %s', locale => {
    expect(alphabetIssues('', 'ȩҗ', locale, [])).toEqual([])
  })
})

describe('alphabet findings', () => {
  it('reports each affected word and distinct letter once in their text order', () => {
    expect(alphabetIssues('', 'ȩȩł! ȩȩł! māin męnu', 'en', []))
      .toEqual(['letters outside the en alphabet: "ȩȩł" (ȩ ł), "māin" (ā), "męnu" (ę)'])
  })

  it('normalizes source names and exemption entries independently', () => {
    expect(alphabetIssues('Dvořák', 'Dvořák ou Jiřík', 'fr', ['Jiřina'])).toEqual([])
    expect(alphabetIssues('', 'Les āmes', 'fr', ['a', '\u0304']))
      .toEqual(['letters outside the fr alphabet: "āmes" (ā)'])
  })

  it('honors a case-insensitive exemption for the full hyphenated name', () => {
    expect(alphabetIssues('', 'DVOŘÁK-STUDIO DVOŘÁK-STORE', 'en', ['Dvořák-Studio']))
      .toEqual(['letters outside the en alphabet: "DVOŘÁK-STORE" (Ř)'])
  })
})
