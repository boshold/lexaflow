import { describe, expect, it } from 'vitest'
import { repairMisDecoded } from '../../../src/core/encoding.js'
import { NATIVE_LATIN } from '../../../src/core/alphabet.js'
import { verifyItem } from '../../../src/adapters/ai/verify.js'
import { garble } from './code-page-garble.js'

const GARBLES: Record<string, (text: string) => string> = {
  'windows-1250': text => garble(text, 'windows-1250'),
  'iso-8859-2': text => garble(text, 'iso-8859-2'),
  'windows-1252': text => garble(text, 'windows-1252'),
  'latin-1': text => garble(text, 'latin-1'),
}
/** Pages the repair never reads through: their garbles must be restored exactly or retried */
const FOREIGN_PAGES = ['iso-8859-15', 'windows-1257', 'windows-1254', 'windows-1258', 'iso-8859-3', 'iso-8859-4', 'iso-8859-10',
  'iso-8859-13', 'iso-8859-14', 'iso-8859-16', 'x-mac-roman', 'x-mac-ce']
const foreign = garble
const LOCALES = ['cs', 'sk', 'pl', 'ro', 'tr', 'de', 'hu', 'hr', 'fr', 'es', 'it', 'pt', 'sv', 'fi']

function lowerLetters(locale: string): string[] {
  return [...new Set([...(NATIVE_LATIN[locale] ?? '')].map(char => char.toLowerCase()).filter(char => [...char].length === 1))]
}

/** Invented words: every native letter alone and every pair of them, lower, Capitalised and UPPER */
export function sweepWords(locale: string): string[] {
  const letters = lowerLetters(locale)
  const lower = [
    ...letters.flatMap(char => [`${char}ra`, `bo${char}`, `ta${char}ne`]),
    ...letters.flatMap(first => letters.map(second => `ka${first}${second}o`)),
  ]
  return [...new Set(lower.flatMap(word => [word, word.charAt(0).toUpperCase() + word.slice(1), word.toUpperCase()]))]
}

export function garbles(word: string, pages: Record<string, (text: string) => string> = GARBLES): Array<[string, string]> {
  return Object.entries(pages).flatMap(([page, garble]): Array<[string, string]> => {
    const text = garble(word)
    const spaced = text.replaceAll(' ', ' ')
    return spaced === text ? [[page, text]] : [[page, text], [`${page} 0xA0`, spaced]]
  }).filter(([, text]) => text !== word)
}

describe('encoding repair sweep', () => {
  it.each(LOCALES)('repairs a %s garble to exactly the original or not at all', (locale) => {
    const textChecks = { targetLocale: locale, encoding: true, script: true, allow: [] }
    for (const word of sweepWords(locale)) {
      for (const [page, text] of garbles(word)) {
        const repaired = repairMisDecoded(text, locale)
        expect(repaired === undefined || repaired === word, `${locale} ${page} ${word} → ${repaired}`).toBe(true)
        const result = verifyItem({ source: 'Item', translation: text, interpolation: { prefix: '{', suffix: '}' }, textChecks })
        if (result.ok && result.repairedEncoding === true) expect(result.text, `${locale} ${page} ${word}`).toBe(word)
      }
    }
  })

  const FOREIGN = Object.fromEntries(FOREIGN_PAGES.map(page => [page, (text: string) => foreign(text, page)]))

  it.each(LOCALES)('repairs a %s garble of a page outside the repair set to exactly the original or not at all', (locale) => {
    const textChecks = { targetLocale: locale, encoding: true, script: true, allow: [] }
    const words = sweepWords(locale)
    words.forEach((word, index) => {
      const partner = words[(index * 7 + 3) % words.length]!
      const inScope = GARBLES['windows-1250']!(partner)
      for (const [page, text] of garbles(word, FOREIGN)) {
        for (const [original, garbled] of [[word, text], [`${word} ${partner}`, `${text} ${inScope}`]] as const) {
          const repaired = repairMisDecoded(garbled, locale)
          expect(repaired === undefined || repaired === original, `${locale} ${page} ${original} → ${repaired}`).toBe(true)
          const result = verifyItem({ source: 'Item', translation: garbled, interpolation: { prefix: '{', suffix: '}' }, textChecks })
          if (result.ok && result.repairedEncoding === true) expect(result.text, `${locale} ${page} ${original}`).toBe(original)
        }
      }
    })
  })

  it.each([
    ['cs', 'Výpůjčka', 'iso-8859-15'], ['cs', 'Žába', 'iso-8859-15'], ['fr', 'à côté', 'iso-8859-15'],
    ['sk', 'ďakujem', 'windows-1257'], ['cs', 'Výpůjčka', 'windows-1257'],
  ])('never reads a %s word garbled through a foreign page as other letters: %s (%s)', (locale, word, page) => {
    const text = foreign(word, page)
    expect([undefined, word]).toContain(repairMisDecoded(text, locale))
    const result = verifyItem({ source: 'Item', translation: text, interpolation: { prefix: '{', suffix: '}' }, textChecks: { targetLocale: locale, encoding: true, script: true, allow: [] } })
    if (result.ok) expect(result.text).toBe(result.repairedEncoding === true ? word : text)
  })

  it('still repairs the French pairs of windows-1250', () => {
    for (const [garbled, word] of [['Ă©tĂ©', 'été'], ['Ă¨re', 'ère'], ['reĂ§u', 'reçu'], ['prĂŞt', 'prêt'], ['Ă  la', 'à la']]) {
      expect(repairMisDecoded(garbled!, 'fr')).toBe(word)
    }
  })

  it.each([
    ['cs', 'čtvrť'], ['cs', 'Žába'], ['es', 'niño'], ['fr', 'île'], ['ro', 'înalt'], ['ro', 'îmbrăcat'], ['cs', 'žluťoučký'],
  ])('never reads a %s word garbled through iso-8859-2 as other letters: %s', (locale, word) => {
    const text = GARBLES['iso-8859-2']!(word)
    expect([undefined, word]).toContain(repairMisDecoded(text, locale))
    const result = verifyItem({ source: 'Item', translation: text, interpolation: { prefix: '{', suffix: '}' }, textChecks: { targetLocale: locale, encoding: true, script: true, allow: [] } })
    expect(result.ok ? result.text : word).toBe(result.ok && result.repairedEncoding !== true ? text : word)
  })

  it('still repairs the common French letters garbled through windows-1250 and windows-1252', () => {
    for (const word of ['empruntés', 'bibliothèque', 'à', 'reçu', 'prêts', 'maïs', 'Été', 'ÉTÉ']) {
      for (const page of ['windows-1250', 'windows-1252'] as const) {
        expect(repairMisDecoded(GARBLES[page]!(word), 'fr'), `${page} ${word}`).toBe(word)
      }
    }
  })
})
