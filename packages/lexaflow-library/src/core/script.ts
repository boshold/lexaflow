import { localeScript } from './encoding.js'

/** ISO 15924 codes of `Intl.Locale.maximize()` that stand for several Unicode scripts */
const SCRIPT_GROUPS: Record<string, string[]> = {
  Jpan: ['Hani', 'Hira', 'Kana'],
  Kore: ['Hang', 'Hani'],
  Hans: ['Hani'],
  Hant: ['Hani'],
}

const WORD = /[\p{L}\p{M}\p{N}]+/gu
const LATIN = /\p{sc=Latn}/u
const CYRILLIC = /\p{sc=Cyrl}/u
const NON_LATIN_LETTER = /[^\p{sc=Latn}\P{L}]/u

const foreignPatterns = new Map<string, RegExp | null>()

/** A letter of a script `locale` does not write (Latin is written everywhere); `null` when the script is unknown */
function foreignPattern(locale: string): RegExp | null {
  const cached = foreignPatterns.get(locale)
  if (cached !== undefined) return cached
  const script = localeScript(locale)
  let pattern: RegExp | null = null
  if (script !== undefined) {
    const scripts = SCRIPT_GROUPS[script] ?? [script]
    try {
      pattern = new RegExp(`[^\\p{sc=Latn}\\p{sc=Zyyy}\\p{sc=Zinh}${scripts.map(name => `\\p{sc=${name}}`).join('')}\\P{L}]`, 'u')
    }
    catch {
      pattern = null
    }
  }
  foreignPatterns.set(locale, pattern)
  return pattern
}

function foreignLetters(text: string, locale: string): string[] {
  const foreign = foreignPattern(locale)
  if (foreign === null || !foreign.test(text)) return []
  return [...text].filter(char => foreign.test(char))
}

/**
 * Letters of a script `locale` does not use that are neither in the source nor in an `allow` entry; a
 * translation with such letters fails verification.
 */
export function foreignScriptLetters(source: string, target: string, locale: string, allow: readonly string[]): string[] {
  const letters = foreignLetters(target, locale).filter(char => !source.includes(char) && !allow.some(entry => entry.includes(char)))
  return [...new Set(letters)]
}

/**
 * `script` check: words with letters of a script `locale` does not use, and words that mix Latin and Cyrillic
 * letters. A word of the source is not reported, nor a word that is an `allow` entry; a foreign letter inside
 * any `allow` entry is allowed.
 */
export function scriptIssues(source: string, target: string, locale: string, allow: readonly string[]): string[] {
  if (!NON_LATIN_LETTER.test(target)) return []
  const foreignInValue = foreignPattern(locale)?.test(target) === true
  if (!foreignInValue && !(CYRILLIC.test(target) && LATIN.test(target))) return []
  const sourceWords = new Set(Array.from(source.matchAll(WORD), match => match[0].toLowerCase()))
  const allowed = new Set(allow.map(entry => entry.toLowerCase()))
  const foreign = new Set<string>()
  const mixed = new Set<string>()
  for (const [word] of target.matchAll(WORD)) {
    const lower = word.toLowerCase()
    if (sourceWords.has(lower) || allowed.has(lower)) continue
    if (foreignLetters(word, locale).some(char => !allow.some(entry => entry.includes(char)))) foreign.add(word)
    else if (LATIN.test(word) && CYRILLIC.test(word)) mixed.add(word)
  }
  const quote = (words: Set<string>): string => [...words].map(word => `"${word}"`).join(', ')
  return [
    ...(foreign.size > 0 ? [`letters of a script ${locale} does not use: ${quote(foreign)}`] : []),
    ...(mixed.size > 0 ? [`Latin and Cyrillic letters in one word: ${quote(mixed)}`] : []),
  ]
}
