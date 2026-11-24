import { localeLanguage } from '../../core/locale-language.js'
import type { MeaningConflict } from '../../types/message-gate.js'

// Match explicit clock boundaries only. A negated or multi-deadline sentence needs contextual review.
const clock = '(?<!\\d)([01]?\\d|2[0-3])[:：]([0-5]\\d)(?!\\d)'

const clockBounds: Record<string, readonly [RegExp, RegExp]> = {
  de: [new RegExp('\\bvor\\s+' + clock, 'iu'), new RegExp('\\b(?:spätestens (?:um |bis )?|bis(?: um)?)\\s*' + clock, 'iu')],
  en: [new RegExp('\\bbefore\\s+' + clock, 'iu'), new RegExp('\\b(?:by|no later than|at or before)\\s+' + clock, 'iu')],
  pl: [new RegExp('\\bprzed (?:godziną )?' + clock, 'iu'), new RegExp('(?:najpóźniej (?:o )?|\\bdo )(?:godzin(?:ą|y|ie) )?' + clock, 'iu')],
  ja: [new RegExp(clock + '(?:分)?(?:より前に|より前|前に)'), new RegExp(clock + '(?:分)?までに')],
}

function explicitBoundary(text: string, locale: string) {
  const bounds = clockBounds[localeLanguage(locale)]
  if (!bounds || /(?:\d\s*[ap]\.?m\.?\b|午[前後])/iu.test(text) || /\b(?:not|never|nicht|nie)\b[^.!?;\n]{0,40}\b(?:before|vor|przed)\b|\bfrühestens\b/iu.test(text)) return
  const inclusive = bounds[1].exec(text)
  const strict = bounds[0].exec(text)
  const match = inclusive ?? strict
  if (!match || (inclusive && strict && !inclusive[0].includes(strict[0]))) return
  const times = new Set([...text.matchAll(new RegExp(clock, 'gu'))].map(time => Number(time[1]) * 60 + Number(time[2])))
  if (times.size !== 1) return
  return { minute: Number(match[1]) * 60 + Number(match[2]), inclusive: Boolean(inclusive) }
}

export function compareExplicitDeadline(source: string, candidate: string, sourceLocale: string, targetLocale: string): boolean | undefined {
  const expected = explicitBoundary(source, sourceLocale)
  if (!expected) return
  const actual = explicitBoundary(candidate, targetLocale)
  if (actual && expected.minute === actual.minute) return expected.inclusive === actual.inclusive
}

/** Select sensitive pairs for a concrete counterexample in the existing review request. */
export function meaningConstraint(source: string, translation: string): MeaningConflict | undefined {
  const pair = source + '\n' + translation
  return constraintSignals.find(([, signal]) => signal.test(pair))?.[0]
}

const constraintSignals: ReadonlyArray<readonly [MeaningConflict, RegExp]> = [
  ['deadline', /(?:\b(?:before|by|vor|bis|przed|do)\s+(?:godziną\s+)?\d{1,2}:\d{2}|\d{1,2}:\d{2}(?:まで|より前)|spätestens|deadline|einschließlich|(?:before|through|vor|bis|przed)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|poniedział|wtork|środ|czwart|piąt)|曜日(?:まで|より前))/iu],
  ['numeric-boundary', /(?:\b(?:at least|at most|fewer than|smaller than|more than|less than|mindestens|höchstens|mehr als|kleiner als|co najmniej|mniej niż)\b|以上|以下|未満)/iu],
  ['exception', /(?:\b(?:unless|except|only if|nur [^.!?;,]{1,35},? wenn|außer|chyba że|tylko jeśli)\b|限り)/iu],
  ['permission', /(?:\b(?:teammitglied|teamleitung|team member|only the|owner|guests?|may|allowed|darf|dürfen|eigentümer|właściciel|goście)\b|所有者|権限)/iu],
  ['obligation', /(?:\b(?:must|required|optional|können|müssen|możesz|musi|muss|erforderlich|freiwillig|obowiązkowa)\b|必須|任意)/iu],
  ['negation', /(?:\b(?:not|never|no|nicht|kein(?:e[nsrm]?)?|nie)\b|ません)/iu],
]

// Explicit comparisons with the same quantity on both sides can be checked without translating the noun.
const numberWords: Readonly<Record<string, number>> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  ein: 1, eins: 1, zwei: 2, drei: 3, vier: 4, fünf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9, zehn: 10,
  jeden: 1, dwa: 2, trzy: 3, cztery: 4, pięć: 5, sześć: 6, siedem: 7, osiem: 8, dziewięć: 9, dziesięć: 10,
}

const operators = {
  gt: /(?:(?<!no )more than|greater than|mehr als|więcej niż)\s+([\p{L}]+|\d+)/iu,
  ge: /(?:at least|mindestens|co najmniej)\s+([\p{L}]+|\d+)/iu,
  lt: /(?:fewer than|less than|smaller than|weniger als|kleiner als|mniej niż)\s+([\p{L}]+|\d+)/iu,
  le: /(?:at most|no more than|höchstens|co najwyżej)\s+([\p{L}]+|\d+)/iu,
}
const japaneseOperators = new Map([['以上', 'ge'], ['以下', 'le'], ['未満', 'lt'], ['を超え', 'gt']])

function quantity(text: string) {
  if (/[.,]\d|[.!?]\s+\S|\b(?:not|nicht|nie)\b/iu.test(text)) return
  const normalized = text.normalize('NFKC').toLowerCase()
  const ja = /(?:^|[^\d])([0-9]+)\s*(?:[a-z]+|[枚人件個本回日分秒])?\s*(以上|以下|未満|を超え)/u.exec(normalized)
  if (ja) return { operator: japaneseOperators.get(ja[2] ?? ''), n: Number(ja[1]) }
  const matches = Object.entries(operators).flatMap(([operator, re]) => {
    const token = re.exec(normalized)?.[1]
    if (!token) return []
    const n = numberWords[token] ?? Number(token)
    return Number.isSafeInteger(n) ? [{ operator, n }] : []
  })
  if (matches.length === 1) return matches[0]
}

// An affirmative subject can itself be negative (“nobody sends a message”). Compare explicit verb phrases only.
function sendPolarity(text: string): boolean | undefined {
  if (/[,;:]|[.!?]\s+\S|\b(?:unless|except|only|nobody|never|niemand|niemals|nur|nikt|wenn|if|czy|jeśli|aber|sondern|but)\b/iu.test(text)) return
  if (/\b(?:does not send (?:a |an |any |the )|sends no |sendet kein(?:e[nsrm]?)? |nie wysyła |nie powoduje wysłania )|送信(?:され|し)ません/iu.test(text)) return false
  if (/\b(?:sends (?:a |an |the )|sendet (?:ein(?:e[nsrm]?)? |d(?:en|ie|as) )|wysyła )|送信(?:され|し)ます/iu.test(text)) return true
}

export function conflictingMeaning(source: string, candidate: string, sourceLocale: string, targetLocale: string): MeaningConflict | undefined {
  if (compareExplicitDeadline(source, candidate, sourceLocale, targetLocale) === false) return 'deadline'
  const expected = quantity(source)
  const actual = quantity(candidate)
  if (expected && actual && expected.n === actual.n && expected.operator !== actual.operator) return 'numeric-boundary'
  const from = sendPolarity(source)
  const to = sendPolarity(candidate)
  if (from !== undefined && to !== undefined && from !== to) return 'negation'
}
