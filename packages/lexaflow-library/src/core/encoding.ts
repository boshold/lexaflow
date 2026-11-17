import { localeLanguage } from './echo.js'

/**
 * UTF-8 read as a single-byte code page: 2 to 4 adjacent characters whose bytes in that code page decode as
 * strict UTF-8 to one plausible character. `script`: the locale script whose own letters form such pairs in real
 * text (Ukrainian "Рік": "Рі" is "г" read as windows-1251), so a single hit there needs more evidence.
 */
interface CodePage {
  bytes: ReadonlyMap<string, number>
  script?: 'Cyrl' | 'Grek'
}

const CODE_PAGES: ReadonlyArray<{ name: string; script?: 'Cyrl' | 'Grek' }> = [
  // iso-8859-1 is windows-1252 in the Encoding Standard
  { name: 'windows-1252' },
  { name: 'windows-1250' },
  { name: 'iso-8859-2' },
  { name: 'windows-1251', script: 'Cyrl' },
  { name: 'windows-1253', script: 'Grek' },
  { name: 'iso-8859-7', script: 'Grek' },
]

// https://encoding.spec.whatwg.org/index-windows-1252.txt; ICU differs across Node versions.
const WINDOWS_1252_C1 = '\u20AC\u0081\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u008D\u017D\u008F'
  + '\u0090\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u009D\u017E\u0178'

interface Tables {
  pages: CodePage[]
  /** Any character that is a continuation byte (0x80 to 0xBF) in one of the code pages */
  continuation: RegExp
}

let tables: Tables | undefined

function loadTables(): Tables {
  if (tables) return tables
  const continuation = new Set<string>()
  const pages = CODE_PAGES.map(({ name, script }) => {
    const decoder = name === 'windows-1252' ? undefined : new TextDecoder(name)
    const bytes = new Map<string, number>()
    for (let byte = 0x80; byte <= 0xFF; byte++) {
      const char = decoder
        ? decoder.decode(Uint8Array.of(byte))
        : byte < 0xA0 ? WINDOWS_1252_C1.charAt(byte - 0x80) : String.fromCharCode(byte)
      if (char.length !== 1 || char < '\u00A0' || char === '\uFFFD' || bytes.has(char)) continue
      bytes.set(char, byte)
      if (byte <= 0xBF) continuation.add(char)
    }
    return { bytes, ...(script && { script }) }
  })
  const escaped = [...continuation].map(char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')
  tables = { pages, continuation: new RegExp(`[${escaped}]`, 'g') }
  return tables
}

const NON_ASCII = /[^\u0000-\u007F]/
const CONTROL = /[\u0080-\u009F\uFFFD]/
const TYPOGRAPHIC = '\u00A0§©«®°¶·»‐‑–—‘’‚“”„†‡•…‰‹›€™'
/** Latin letters of European languages: Latin-1 Supplement, Latin Extended-A, Romanian comma letters */
const LATIN_LETTER = /^[À-ÖØ-öø-ſȘ-ț]$/
/** Romanian upper case Ă is a letter; before punctuation that closes a word it is not a lead byte */
const CLOSERS = '…’”»'
/** Quotes, dashes and ellipsis: real Cyrillic text has "Р" before them («СССР») */
const QUOTES_AND_DASHES = '«»–—‘’“”„…‹›'
const RUSSIAN = 'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюяЁё'
/** Cyrillic letters outside Russian that belong to the alphabet of a language */
const CYRILLIC_ALPHABETS: Record<string, string> = {
  uk: 'ІіЇїЄєҐґ',
  be: 'ЎўІі',
  sr: 'ЂђЈјЉљЊњЋћЏџ',
  mk: 'ЃѓЅѕЈјЉљЊњЌќЏџ',
  kk: 'ӘәҒғҚқҢңӨөҰұҮүҺһІі',
  ky: 'ҢңӨөҮү',
  mn: 'ӨөҮү',
  tg: 'ҒғӢӣҚқӮӯҲҳҶҷ',
}
const GREEK = /^[ΆΈ-ΊΌΎ-ΡΣ-ώ]$/

interface Plausible {
  script: string | undefined
  test(char: string): boolean
  /** A letter of the locale's own non-Latin alphabet */
  ownLetter(char: string): boolean
  /** Upper case Ă is a letter of the language (ro, vi) */
  breve: boolean
}

/** windows-1251 characters of the UTF-8 lead bytes D0 and D1, which start every Cyrillic letter */
const PAIR_LEADS = 'РС'
/** Never the second character of a counted pair: spacing, and marks that follow a name ("МИР®") */
const NOT_PAIR_END = '\u00A0\u00AD®™©'

/** Lead characters of mis-decoded letters in the locale's own code page (UTF-8 D0/D1 in windows-1251, CE/CF in Greek) */
const CHAIN_LEADS: Record<string, string> = { Cyrl: 'РС', Grek: 'ΞΟ' }

/** Languages whose alphabet has Ă: an Ă-led sequence there needs the same evidence as an own-script pair */
const BREVE_LANGUAGES = new Set(['ro', 'vi'])

const plausibleByLocale = new Map<string, Plausible>()

export function localeScript(locale: string): string | undefined {
  try {
    return new Intl.Locale(locale).maximize().script
  }
  catch {
    return undefined
  }
}

/** Characters a mis-decoded sequence may stand for in `locale`: Latin letters, typographic punctuation, the locale's own letters */
function plausibleFor(locale: string): Plausible {
  const cached = plausibleByLocale.get(locale)
  if (cached) return cached
  const script = localeScript(locale)
  const cyrillic = script === 'Cyrl' ? RUSSIAN + (CYRILLIC_ALPHABETS[localeLanguage(locale)] ?? '') : ''
  const ownLetter = (char: string): boolean => (script === 'Cyrl' && cyrillic.includes(char)) || (script === 'Grek' && GREEK.test(char))
  const plausible: Plausible = {
    script,
    test: char => LATIN_LETTER.test(char) || TYPOGRAPHIC.includes(char) || ownLetter(char),
    ownLetter,
    breve: BREVE_LANGUAGES.has(localeLanguage(locale)),
  }
  plausibleByLocale.set(locale, plausible)
  return plausible
}

function sequenceLength(lead: number): number {
  if (lead >= 0xC2 && lead <= 0xDF) return 2
  if (lead >= 0xE0 && lead <= 0xEF) return 3
  if (lead >= 0xF0 && lead <= 0xF4) return 4
  return 0
}

/** One character from a lead byte and its continuation bytes (0x80 to 0xBF); `undefined` for overlong forms and surrogates */
function decodeUtf8(bytes: readonly number[]): string | undefined {
  const [lead = 0, ...rest] = bytes
  const initial = bytes.length === 2 ? lead & 0x1F : bytes.length === 3 ? lead & 0x0F : lead & 0x07
  const codePoint = rest.reduce((value, byte) => (value << 6) | (byte & 0x3F), initial)
  const minimum = bytes.length === 2 ? 0x80 : bytes.length === 3 ? 0x800 : 0x10000
  if (codePoint < minimum || codePoint > 0x10FFFF || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) return undefined
  return String.fromCodePoint(codePoint)
}

interface Hit {
  start: number
  end: number
  text: string
  /** Found in a code page of the locale's own script */
  ownScript: boolean
  /** Real text of the locale has the same sequence: a single hit is not enough */
  ambiguous: boolean
}

/** Hit starting at `index`: the first code page whose bytes decode to a plausible character */
function hitAt(text: string, index: number, pages: readonly CodePage[], plausible: Plausible): Hit | undefined {
  const first = text.charAt(index)
  for (const page of pages) {
    const lead = page.bytes.get(first)
    if (lead === undefined) continue
    const length = sequenceLength(lead)
    if (length === 0 || index + length > text.length) continue
    const bytes = [lead]
    for (let offset = 1; offset < length; offset++) {
      const byte = page.bytes.get(text.charAt(index + offset))
      if (byte === undefined || byte > 0xBF) break
      bytes.push(byte)
    }
    if (bytes.length !== length) continue
    if (first === 'Ă' && CLOSERS.includes(text.charAt(index + 1))) continue
    const decoded = decodeUtf8(bytes)
    if (decoded === undefined || !plausible.test(decoded)) continue
    const ownScript = page.script !== undefined && page.script === plausible.script
    return { start: index, end: index + length, text: text.slice(index, index + length), ownScript, ambiguous: ownScript || (plausible.breve && first === 'Ă') }
  }
  return undefined
}

const LOWER_CASE = /^\p{Ll}$/u

export interface MisDecoded {
  /** The sequence shown in the finding */
  text: string
  /** Real text cannot have it: a foreign code page, a control character, a 3+ byte sequence or a chain of 3+ own-script pairs */
  certain: boolean
}

/**
 * First mis-decoded character sequence in `text` for the target locale: C1 controls, U+FFFD, or a sequence that
 * re-encoded with a single-byte code page decodes as UTF-8. In a Cyrillic or Greek locale a hit of that script's
 * code page counts only after a lower-case letter or next to another hit (both only when led by Р, С, Ξ or Ο), with three or more characters, or (Cyrillic)
 * when the value has two pairs led by Р or С whose second character is not a letter of the alphabet, a no-break
 * space, a soft hyphen or ® ™ ©, one of them not a quote or dash. In a language with Ă (ro), an Ă-led sequence needs the same evidence.
 */
export function misDecoded(text: string, locale: string): string | undefined {
  return misDecodedFinding(text, locale)?.text
}

/** {@link misDecoded} with whether the finding is certain; only certain findings are rejected when written */
export function misDecodedFinding(text: string, locale: string): MisDecoded | undefined {
  if (!NON_ASCII.test(text)) return undefined
  const control = CONTROL.exec(text)
  if (control) return { text: control[0], certain: true }
  const { pages, continuation } = loadTables()
  const plausible = plausibleFor(locale)
  const hits: Hit[] = []
  // Every sequence has a continuation character right after its lead
  continuation.lastIndex = 0
  for (let match = continuation.exec(text); match !== null; match = continuation.exec(text)) {
    const start = match.index - 1
    if (start < (hits.at(-1)?.end ?? 0)) continue
    const hit = hitAt(text, start, pages, plausible)
    if (hit === undefined) continue
    hits.push(hit)
    continuation.lastIndex = hit.end
  }
  // 0.6.0 rule (Cyrillic only): two windows-1251 pairs led by Р or С (bytes D0, D1) whose second character is neither a
  // letter of the alphabet, a no-break space, a soft hyphen nor ® ™ ©, one of them not a quote or dash
  const foreignPairs = plausible.script === 'Cyrl'
    ? hits.filter(hit => hit.ownScript && hit.end - hit.start === 2 && PAIR_LEADS.includes(hit.text.charAt(0))
      && !NOT_PAIR_END.includes(hit.text.charAt(1)) && !plausible.ownLetter(hit.text.charAt(1)))
    : []
  const pairsCount = foreignPairs.length >= 2 && foreignPairs.some(hit => !QUOTES_AND_DASHES.includes(hit.text.charAt(1)))
  // Own-script hits chain only when both are led like a mis-decoded letter ("Р”Р°"); caps words such as "ГІГІ" do not
  const leads = CHAIN_LEADS[plausible.script ?? ''] ?? ''
  const chainable = (hit: Hit): boolean => hit.ownScript && leads.includes(hit.text.charAt(0))
  const linked = (left: Hit | undefined, right: Hit | undefined): boolean => left !== undefined && right !== undefined
    && left.end === right.start && (!(left.ownScript || right.ownScript) || (chainable(left) && chainable(right)))
  const chains = new Map<Hit, number>()
  let chain: Hit[] = []
  for (const hit of [...hits, undefined]) {
    const last = chain.at(-1)
    if (last !== undefined && (hit === undefined || !chainable(last) || !chainable(hit) || last.end !== hit.start)) {
      for (const member of chain) chains.set(member, chain.length)
      chain = []
    }
    if (hit !== undefined) chain.push(hit)
  }
  // Certain: not ambiguous, a 3+ byte sequence ("вЂ”"), or a chain of 3+ own-script pairs ("Р”Р°Р№")
  const certain = (hit: Hit): boolean => !hit.ambiguous || hit.end - hit.start >= 3 || (chains.get(hit) ?? 1) >= 3
  const counted = hits.filter((hit, index) => !hit.ambiguous
    || hit.end - hit.start >= 3
    || (LOWER_CASE.test(text.charAt(hit.start - 1)) && (!hit.ownScript || chainable(hit)))
    || linked(hits[index - 1], hit)
    || linked(hit, hits[index + 1])
    || (pairsCount && foreignPairs.includes(hit)))
  // In the locale's own script, a pair before a quote or dash ("Р»") is a weaker example than a letter pair
  const pick = (list: Hit[]): Hit | undefined => list.find(hit => !hit.ownScript || !QUOTES_AND_DASHES.includes(hit.text.slice(1))) ?? list[0]
  const shown = pick(counted.filter(certain)) ?? pick(counted)
  return shown === undefined ? undefined : { text: shown.text, certain: certain(shown) }
}
