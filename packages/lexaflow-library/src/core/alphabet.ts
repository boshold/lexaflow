import { localeLanguage } from './echo.js'
import { localeScript } from './encoding.js'

/** Latin letters every Latin, Cyrillic and Greek locale accepts: ASCII and Latin-1, for names and loanwords */
const LATIN_BASE = 'A-Za-zªºÀ-ÖØ-öø-ÿ'

/** Letters beyond {@link LATIN_BASE} in the alphabet of a Latin-script language; `''` for none */
const LATIN_EXTRA: Record<string, string> = {
  af: '', ca: 'ŀĿ', cy: 'ŴŵŶŷ', da: '', de: '', en: '', es: '', eu: '', fil: '', ga: '', gl: '', id: '', it: '',
  lb: '', ms: '', nb: '', nl: '', nn: '', no: '', pt: '', sq: '', sv: '', sw: '', tl: '',
  fr: 'ŒœŸ',
  cs: 'ČčĎďĚěŇňŘřŠšŤťŮůŽž',
  sk: 'ČčĎďĹĺĽľŇňŔŕŠšŤťŽž',
  pl: 'ĄąĆćĘęŁłŃńŚśŹźŻż',
  hu: 'ŐőŰű',
  ro: 'ĂăȘșȚțŞşŢţ',
  tr: 'ĞğİıŞş',
  az: 'ƏəĞğİıŞş',
  sl: 'ČčŠšŽž',
  hr: 'ČčĆćĐđŠšŽž',
  bs: 'ČčĆćĐđŠšŽž',
  sr: 'ČčĆćĐđŠšŽž',
  et: 'ŠšŽž',
  fi: 'ŠšŽž',
  lv: 'ĀāČčĒēĢģĪīĶķĻļŅņŠšŪūŽž',
  lt: 'ĄąČčĘęĖėĮįŠšŲųŪūŽž',
  mt: 'ĊċĠġĦħŻż',
  eo: 'ĈĉĜĝĤĥĴĵŜŝŬŭ',
  is: '',
}

const RUSSIAN = 'А-яЁё'
/** Cyrillic letters beyond Russian in the alphabet of a language */
const CYRILLIC_EXTRA: Record<string, string> = {
  ru: '',
  bg: 'Ѝѝ',
  uk: 'ІіЇїЄєҐґ',
  be: 'ЎўІі',
  sr: 'ЂђЈјЉљЊњЋћЏџ',
  mk: 'ЃѓЅѕЈјЉљЊњЌќЏџ',
  kk: 'ӘәҒғҚқҢңӨөҰұҮүҺһІі',
  ky: 'ҢңӨөҮү',
  mn: 'ӨөҮү',
  tg: 'ҒғӢӣҚқӮӯҲҳҶҷ',
}
const GREEK = 'ΆΈ-ΊΌΎ-ΡΣ-ώ'

const WORD = /[\p{L}\p{M}\p{N}]+/gu

const outsidePatterns = new Map<string, RegExp | null>()

function ownLetters(language: string, script: string | undefined): string | undefined {
  if (script === 'Latn') return LATIN_EXTRA[language]
  if (script === 'Cyrl') {
    const extra = CYRILLIC_EXTRA[language]
    return extra === undefined ? undefined : RUSSIAN + extra
  }
  if (script === 'Grek' && language === 'el') return GREEK
  return undefined
}

/**
 * A Latin letter or a letter of the locale's script outside the alphabet of `locale` (other scripts are the
 * `script` check's); `null` when the alphabet is not known
 */
function outsidePattern(locale: string): RegExp | null {
  const cached = outsidePatterns.get(locale)
  if (cached !== undefined) return cached
  const script = localeScript(locale) ?? ''
  const own = ownLetters(localeLanguage(locale), script)
  const pattern = own === undefined ? null : new RegExp(`(?=[\\p{sc=Latn}\\p{sc=${script}}])[^${LATIN_BASE}${own}\\P{L}]`, 'u')
  outsidePatterns.set(locale, pattern)
  return pattern
}

/**
 * `alphabet` check: words with a Latin, Cyrillic or Greek letter outside the alphabet of `locale` (plus ASCII and
 * Latin-1 letters for names and loanwords), such as a look-alike letter or a garble no code page explains. A word
 * of the source is not reported, nor a word that is an `allow` entry; a letter inside any `allow` entry is allowed.
 * Locales whose alphabet is not known are not checked.
 */
export function alphabetIssues(source: string, target: string, locale: string, allow: readonly string[]): string[] {
  const outside = outsidePattern(locale)
  if (outside === null) return []
  const text = target.normalize('NFC')
  if (!outside.test(text)) return []
  const sourceWords = new Set(Array.from(source.normalize('NFC').matchAll(WORD), match => match[0].toLowerCase()))
  const allowed = new Set(allow.map(entry => entry.normalize('NFC').toLowerCase()))
  const allowedLetters = allow.join('').normalize('NFC')
  const words = new Map<string, Set<string>>()
  for (const [word] of text.matchAll(WORD)) {
    const lower = word.toLowerCase()
    if (sourceWords.has(lower) || allowed.has(lower)) continue
    const letters = [...word].filter(char => outside.test(char) && !allowedLetters.includes(char))
    if (letters.length > 0) words.set(word, new Set([...(words.get(word) ?? []), ...letters]))
  }
  if (words.size === 0) return []
  const quoted = [...words].map(([word, letters]) => `"${word}" (${[...letters].join(' ')})`).join(', ')
  return [`letters outside the ${locale} alphabet: ${quoted}`]
}
