import { localeLanguage } from './echo.js'
import { localeScript } from './encoding.js'

/** Latin letters every Latin, Cyrillic and Greek locale accepts: ASCII and Latin-1, for names and loanwords */
const LATIN_BASE = 'A-Za-zªºÀ-ÖØ-öø-ÿ'

/** Letters beyond {@link LATIN_BASE} in the alphabet of a Latin-script language; `''` for none */
const LATIN_EXTRA: Record<string, string> = {
  af: '', ca: 'ŀĿ', cy: 'ŴŵŶŷ', da: '', de: 'ẞ', en: '', es: '', eu: '', fil: '', ga: '', gl: '', id: '', it: '',
  lb: '', ms: '', nb: '', nl: 'Ĳĳ', nn: '', no: '', pt: '', sq: '', sv: '', sw: '', tl: '',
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

/** Accented letters of a Latin-script language's own alphabet (upper and lower case), without loanword letters */
export const NATIVE_LATIN: Record<string, string> = {
  af: 'ÊËÎÏÔÛêëîïôû', az: 'ÇƏĞİÖŞÜçəğıöşü', bs: 'ČĆĐŠŽčćđšž', ca: 'ÀÇÉÈÍÏÒÓÚÜĿàçéèíïòóúüŀ', cs: 'ÁČĎÉĚÍŇÓŘŠŤÚŮÝŽáčďéěíňóřšťúůýž',
  cy: 'ÂÊÎÔÛŴŶâêîôûŵŷ', da: 'ÆØÅæøå', de: 'ÄÖÜäöüßẞ', en: '', eo: 'ĈĜĤĴŜŬĉĝĥĵŝŭ', es: 'ÁÉÍÑÓÚÜáéíñóúü', et: 'ÄÕÖÜŠŽäõöüšž',
  eu: 'Ññ', fi: 'ÅÄÖåäöŠšŽž', fil: '', fr: 'ÀÂÆÇÉÈÊËÎÏÔŒÙÛÜŸàâæçéèêëîïôœùûüÿ', ga: 'ÁÉÍÓÚáéíóú', gl: 'ÁÉÍÓÚÑÜáéíóúñü',
  hr: 'ČĆĐŠŽčćđšž', hu: 'ÁÉÍÓÖŐÚÜŰáéíóöőúüű', id: '', is: 'ÁÐÉÍÓÚÝÞÆÖáðéíóúýþæö', it: 'ÀÈÉÌÍÎÒÓÙÚàèéìíîòóùú', lb: 'ÄËÉäëé',
  lt: 'ĄČĘĖĮŠŲŪŽąčęėįšųūž', lv: 'ĀČĒĢĪĶĻŅŠŪŽāčēģīķļņšūž', ms: '', mt: 'ÀÈÌÒÙĊĠĦŻàèìòùċġħż', nb: 'ÆØÅæøå', nl: 'ÁÉÍÓÚÀÈËÏÖÜĲáéíóúàèëïöüĳ',
  nn: 'ÆØÅæøå', no: 'ÆØÅæøå', pl: 'ĄĆĘŁŃÓŚŹŻąćęłńóśźż', pt: 'ÁÂÃÀÇÉÊÍÓÔÕÚáâãàçéêíóôõú', ro: 'ĂÂÎȘȚŞŢăâîșțşţ', sk: 'ÁÄČĎÉÍĹĽŇÓÔŔŠŤÚÝŽáäčďéíĺľňóôŕšťúýž',
  sl: 'ČŠŽčšž', sq: 'ÇËçë', sr: 'ČĆĐŠŽčćđšž', sv: 'ÅÄÖÉåäöé', sw: '', tl: '', tr: 'ÂÇĞİÎÖŞÛÜâçğıîöşûü',
}

/** Whether a letter belongs to the alphabet of a Latin-script locale; every letter does where the alphabet is not known */
export function nativeLetter(locale: string): (char: string) => boolean {
  const own = NATIVE_LATIN[localeLanguage(locale)]
  if (own === undefined || localeScript(locale) !== 'Latn') return char => /\p{L}/u.test(char)
  return char => /^[A-Za-z]$/.test(char) || own.includes(char)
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

const SOUTH_SLAVIC_ABSENT = 'ЁёЙйЩщЪъЫыЬьЭэЮюЯя'
/** Russian letters a Cyrillic-script language does not write; they mark a sibling language */
const CYRILLIC_ABSENT: Record<string, string> = {
  uk: 'ЁёЪъЫыЭэ',
  bg: 'ЁёЫыЭэ',
  be: 'ИиЩщЪъ',
  sr: SOUTH_SLAVIC_ABSENT,
  mk: SOUTH_SLAVIC_ABSENT,
}
/** Letters of the language that a region does not write, by `language-REGION` */
const REGION_ABSENT: Record<string, string> = {
  'de-CH': 'ßẞ',
  'de-LI': 'ßẞ',
}

function absentLetters(language: string, script: string, region?: string): string {
  return (script === 'Cyrl' ? CYRILLIC_ABSENT[language] ?? '' : '') + (region === undefined ? '' : REGION_ABSENT[`${language}-${region}`] ?? '')
}

const WORD = /[\p{L}\p{M}\p{N}]+/gu
/** Text between spaces without punctuation at its ends; shown whole, so a garbled word keeps its symbols */
const TOKEN = /[^\s\p{P}](?:\S*[^\s\p{P}])?/gu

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
  const script = localeScript(locale)
  const language = localeLanguage(locale)
  const own = ownLetters(language, script)
  if (script === undefined || own === undefined) {
    outsidePatterns.set(locale, null)
    return null
  }
  const absent = absentLetters(language, script, new Intl.Locale(locale).region)
  const outside = `(?=[\\p{sc=Latn}\\p{sc=${script}}])[^${LATIN_BASE}${own}\\P{L}]`
  const pattern = new RegExp(absent === '' ? outside : `[${absent}]|${outside}`, 'u')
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
  const sourceText = source.normalize('NFC')
  const sourceWords = new Set([...sourceText.matchAll(WORD), ...sourceText.matchAll(TOKEN)].map(match => match[0].toLowerCase()))
  const normalized = allow.map(entry => entry.normalize('NFC'))
  const allowed = new Set(normalized.map(entry => entry.toLowerCase()))
  const allowedLetters = new Set(normalized.join(''))
  const exempt = (word: string): boolean => sourceWords.has(word.toLowerCase()) || allowed.has(word.toLowerCase())
  const words = new Map<string, Set<string>>()
  for (const [token] of text.matchAll(TOKEN)) {
    if (words.has(token) || exempt(token)) continue
    const letters = Array.from(token.matchAll(WORD), match => match[0])
      .filter(word => !exempt(word))
      .flatMap(word => [...word].filter(char => outside.test(char) && !allowedLetters.has(char)))
    if (letters.length > 0) words.set(token, new Set(letters))
  }
  if (words.size === 0) return []
  const quoted = [...words].map(([word, letters]) => `"${word}" (${[...letters].join(' ')})`).join(', ')
  return [`letters outside the ${locale} alphabet: ${quoted}`]
}
