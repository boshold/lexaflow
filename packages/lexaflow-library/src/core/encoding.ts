import { localeLanguage } from './echo.js'
import { NATIVE_LATIN, nativeLetter } from './alphabet.js'
import { CODE_PAGE_TABLES } from './code-pages.js'

/**
 * UTF-8 read as a single-byte code page: 2 to 4 adjacent characters whose bytes in that code page decode as
 * strict UTF-8 to one plausible character. `script`: the locale script whose own letters form such pairs in real
 * text (Ukrainian "Рік": "Рі" is "г" read as windows-1251), so a single hit there needs more evidence.
 */
interface CodePage {
  name: string
  bytes: ReadonlyMap<string, number>
  script?: 'Cyrl' | 'Grek'
}

// https://encoding.spec.whatwg.org/index-windows-1252.txt; ICU differs across Node versions.
const WINDOWS_1252_C1 = '\u20AC\u0081\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u008D\u017D\u008F'
  + '\u0090\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u009D\u017E\u0178'
const WINDOWS_1252_HIGH = WINDOWS_1252_C1 + Array.from({ length: 0x60 }, (_, offset) => String.fromCharCode(0xA0 + offset)).join('')

function embeddedTable(name: string): string {
  const table = CODE_PAGE_TABLES[name]
  if (table === undefined) throw new Error(`No embedded table for ${name}`)
  return table
}

// TextDecoder has no Mac Central European and its macintosh table depends on ICU
const MAC_ROMAN = embeddedTable('x-mac-roman')
const MAC_CENTRAL_EUROPEAN = embeddedTable('x-mac-ce')

/** `table`: the characters of bytes 0x80 to 0xFF, else decoded with TextDecoder */
const CODE_PAGES: ReadonlyArray<{ name: string; table?: string; script?: 'Cyrl' | 'Grek' }> = [
  // iso-8859-1 is windows-1252 in the Encoding Standard
  { name: 'windows-1252', table: WINDOWS_1252_HIGH },
  { name: 'windows-1250' },
  { name: 'iso-8859-2' },
  { name: 'windows-1251', script: 'Cyrl' },
  { name: 'windows-1253', script: 'Grek' },
  { name: 'iso-8859-7', script: 'Grek' },
  { name: 'x-mac-roman', table: MAC_ROMAN },
  { name: 'x-mac-ce', table: MAC_CENTRAL_EUROPEAN },
]

interface Tables {
  pages: CodePage[]
  /** Any character that is a continuation byte (0x80 to 0xBF) in one of the code pages */
  continuation: RegExp
}

let tables: Tables | undefined

function loadTables(): Tables {
  if (tables) return tables
  const continuation = new Set<string>()
  const pages = CODE_PAGES.map(({ name, table, script }) => {
    const decoder = table === undefined ? new TextDecoder(name) : undefined
    const bytes = new Map<string, number>()
    for (let byte = 0x80; byte <= 0xFF; byte++) {
      const char = decoder ? decoder.decode(Uint8Array.of(byte)) : table?.charAt(byte - 0x80) ?? ''
      if (char.length !== 1 || char < '\u00A0' || char === '\uFFFD' || bytes.has(char)) continue
      bytes.set(char, byte)
      if (byte <= 0xBF) continuation.add(char)
    }
    return { name, bytes, ...(script && { script }) }
  })
  const escaped = [...continuation].map(char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')
  tables = { pages, continuation: new RegExp(`[${escaped}]`, 'g') }
  return tables
}

const NON_ASCII = /[^\p{ASCII}]/u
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

const LETTER = /^\p{L}$/u
const UPPER_CASE = /^\p{Lu}$/u

/** Byte of `char` in `page` at a continuation position: latin-1 keeps 0x80 to 0x9F as C1 controls, a lost 0xA0 arrives as a space */
function continuationByte(char: string, page: CodePage, twoBytes: boolean): number | undefined {
  const code = char.charCodeAt(0)
  if (char === ' ') return twoBytes ? 0xA0 : undefined
  if (code >= 0x80 && code <= 0x9F) return code
  const byte = page.bytes.get(char)
  return byte !== undefined && byte >= 0x80 && byte <= 0xBF ? byte : undefined
}

/** What `page` reads at `index`: undefined when it cannot encode such a sequence, `null` when its bytes are no UTF-8 character */
function readAt(text: string, index: number, page: CodePage): { length: number; char: string | null } | undefined {
  const lead = page.bytes.get(text.charAt(index))
  if (lead === undefined) return undefined
  const length = sequenceLength(lead)
  if (length === 0 || index + length > text.length) return undefined
  const bytes = [lead]
  for (let offset = 1; offset < length; offset++) {
    const byte = continuationByte(text.charAt(index + offset), page, length === 2)
    if (byte === undefined) return undefined
    bytes.push(byte)
  }
  // A space stands for 0xA0 only where that gives a letter
  const char = decodeUtf8(bytes) ?? null
  if (char !== null && text.charAt(index + 1) === ' ' && !LETTER.test(char)) return undefined
  return { length, char }
}

/** Code pages the repair reads back: windows-1252 (also latin-1 in the Encoding Standard), windows-1250, iso-8859-2 */
const REPAIR_PAGES = ['windows-1252', 'windows-1250', 'iso-8859-2']
/** Latin pages that only veto a repair: a sequence they read as another character may be their garble */
const WITNESS_PAGES = ['iso-8859-15', 'windows-1257', 'windows-1254', 'windows-1258', 'iso-8859-3', 'iso-8859-4', 'iso-8859-10',
  'iso-8859-13', 'iso-8859-14', 'iso-8859-16', 'x-mac-roman', 'x-mac-ce']

let repairTables: { pages: CodePage[]; witness: CodePage[] } | undefined

/** Repair and witness pages from the embedded tables, the same on every Node build */
function repairSet(): { pages: CodePage[]; witness: CodePage[] } {
  repairTables ??= {
    pages: REPAIR_PAGES.map(embeddedPage),
    witness: WITNESS_PAGES.map(embeddedPage),
  }
  return repairTables
}

function embeddedPage(name: string): CodePage {
  return { name, bytes: tableBytes(embeddedTable(name)) }
}

function tableBytes(table: string): Map<string, number> {
  const bytes = new Map<string, number>()
  for (let byte = 0x80; byte <= 0xFF; byte++) {
    const char = table.charAt(byte - 0x80)
    if (char >= '\u00A0' && char !== '\uFFFD' && !bytes.has(char)) bytes.set(char, byte)
  }
  return bytes
}

/**
 * The character the repair pages read at `index` when all that can encode the sequence agree and no witness page
 * reads another letter of the language or typography mark there; undefined otherwise
 */
function unambiguousAt(text: string, index: number, pages: readonly CodePage[], witness: readonly CodePage[], plausible: Plausible, alphabet: string): { length: number; char: string } | undefined {
  const reads = pages.map(page => readAt(text, index, page)).filter(read => read !== undefined)
  const [first] = reads
  if (first?.char == null || !plausible.test(first.char)) return undefined
  if (!reads.every(read => read.length === first.length && read.char === first.char)) return undefined
  // A witness vetoes with another letter of the language or typography: the text may be its garble
  return witness.every((page) => {
    const read = readAt(text, index, page)
    return read?.char == null || read.char === first.char || !targetChar(read.char, alphabet)
  }) ? { length: first.length, char: first.char } : undefined
}

/** A lower-case letter between upper-case neighbours ("DEVč") or an upper-case letter after a lower-case one ("cÎté") */
function wrongCase(decoded: string, before: string, after: string): boolean {
  if (UPPER_CASE.test(decoded)) return LOWER_CASE.test(before)
  if (!LOWER_CASE.test(decoded)) return false
  const neighbours = [before, after].filter(char => LETTER.test(char))
  return neighbours.length > 0 && neighbours.every(char => UPPER_CASE.test(char))
}

/** Whether a skip rule keeps the sequence at `index` as written */
function kept(text: string, index: number, length: number, char: string, plausible: Plausible, native: (char: string) => boolean, alphabet: string): boolean {
  // The result must be a letter of the target language or typography
  if (!targetChar(char, alphabet)) return true
  const first = text.charAt(index)
  const second = text.charAt(index + 1)
  if (first === 'Ă' && CLOSERS.includes(second)) return true
  // Ă is a letter in ro and vi: before a space, no-break space, soft hyphen, dash or another letter it is real text
  if (plausible.breve && first === 'Ă' && (' \u00A0\u00AD\u2013\u2014'.includes(second) || LETTER.test(second))) return true
  // Letters of the locale's own alphabet only ("PÄŤ" in sk): real text as likely as a garble
  if (Array.from(text.slice(index, index + length)).every(item => LETTER.test(item) && native(item))) return true
  return wrongCase(char, text.charAt(index - 1), text.charAt(index + length))
}

/** Any sequence a repair page reads as a plausible character, skip rules ignored */
/**
 * Whether `text` has a sequence that a repair page reads as a plausible character or a witness page as a letter of
 * the language, other than the sequences in `repaired` (start → length)
 */
function hasResidue(text: string, pages: readonly CodePage[], witness: readonly CodePage[], plausible: Plausible, alphabet: string, repaired: ReadonlyMap<number, number> = new Map()): boolean {
  const reads = (index: number, list: readonly CodePage[], fits: (char: string) => boolean): boolean =>
    list.some((page) => {
      const read = readAt(text, index, page)
      return read?.char != null && fits(read.char) && repaired.get(index) !== read.length
    })
  for (let index = 0; index < text.length; index++) {
    if (reads(index, pages, char => plausible.test(char)) || reads(index, witness, char => targetChar(char, alphabet))) return true
  }
  return false
}

/** An accented letter of the language's alphabet or typography */
function targetChar(char: string, alphabet: string): boolean {
  return alphabet.includes(char) || TYPOGRAPHIC.includes(char)
}

/**
 * `text` with its mis-decoded sequences (UTF-8 read as windows-1252, latin-1, windows-1250 or iso-8859-2) turned back
 * into their characters; correct characters stay, so a mixed answer is repaired too. Conservative: a sequence is
 * repaired only when every repair page that can encode it reads the same character, no other Latin page reads another
 * letter of the language there, the result is a letter of the language's alphabet or typography and fits the case of
 * its word, and no skip rule keeps it. All or nothing: when the answer has another sequence that could be a
 * mis-decoding, or the result still has one, the result is undefined (the answer is retried). Undefined too when
 * nothing changes or the language's alphabet is not known. Only for text the encoding check rejected.
 */
export function repairMisDecoded(text: string, locale: string): string | undefined {
  const alphabet = NATIVE_LATIN[localeLanguage(locale)]
  if (!NON_ASCII.test(text) || alphabet === undefined || localeScript(locale) !== 'Latn') return undefined
  const { pages, witness } = repairSet()
  const plausible = plausibleFor(locale)
  const native = nativeLetter(locale)
  let repaired = ''
  const sequences = new Map<number, number>()
  for (let index = 0; index < text.length;) {
    const hit = unambiguousAt(text, index, pages, witness, plausible, alphabet)
    if (hit === undefined || kept(text, index, hit.length, hit.char, plausible, native, alphabet)) {
      repaired += text.charAt(index)
      index++
      continue
    }
    repaired += hit.char
    sequences.set(index, hit.length)
    index += hit.length
  }
  // All or nothing, in the answer (a garble the repair overlaps or leaves) and in the result
  if (sequences.size === 0 || hasResidue(text, pages, witness, plausible, alphabet, sequences)
    || hasResidue(repaired, pages, witness, plausible, alphabet) || misDecodedFinding(repaired, locale) !== undefined) return undefined
  return repaired
}
