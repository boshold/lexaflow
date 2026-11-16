import { filterGlossary } from '../adapters/ai/glossary.js'
import { localeListFor } from './locale-list.js'
import { escapeRegExp, inflectedTermPattern } from './term-patterns.js'
import type { InterpolationConfig } from '../types/config.js'
import type { OutputInterpolationConfig } from '../types/emitter.js'
import type { PluralForm, TranslationEntry } from '../types/entry.js'
import type { LeftoverWordCount, QaCheck, QaConfig, QaFinding, QaSeverity } from '../types/qa.js'
import { entryId } from '../utils/composite-key.js'
import { isExactEcho, localeLanguage } from './echo.js'
import { LeftoverIndex, normalizeWord, stemWord } from './leftover.js'
import { ConsistencyIndex } from './consistency.js'
import type { OtherTranslation } from './consistency.js'
import { DEFAULT_COUNT_VARIABLES, pipePluralFormsFor, pipePluralTarget } from './plurals.js'
import type { PluralDecimals } from './plurals.js'
import type { PipePluralMode } from './plurals.js'
import { countPipePluralForms, detectLinkedMessages, detokenize, parseTokens, splitPipePluralForms, tokenize } from './tokenizer.js'

export const DEFAULT_SEVERITY: Record<QaCheck, QaSeverity> = {
  'placeholders': 'error',
  'literal': 'error',
  'pipe-plurals': 'error',
  'plural-forms': 'warning',
  'max-length': 'error',
  'empty': 'error',
  'glossary': 'warning',
  'unchanged': 'warning',
  'length': 'info',
  'capitalization': 'warning',
  'encoding': 'warning',
  'leftover': 'info',
  'inconsistent': 'info',
}

export const DEFAULT_LENGTH_RATIO = { min: 0.3, max: 3 }
export const DEFAULT_INTERNATIONAL_SHARE = 0.5
const MIN_OTHER_LOCALES = 3
const MIN_LENGTH_FOR_RATIO = 10

const VUE_LITERAL = /^\{'(?:[^'\\]|\\.)*'\}$/
const MARKUP = /<\/?[A-Za-z][^<>]*>/g
// UTF-8 read as Windows-1252: a lead byte Â Ã Ä Å (U+0080 to U+017F: Latin-1 and Latin Extended-A)
// followed by a continuation byte, shown as U+0080-U+00BF or the cp1252 characters of 0x80-0x9F
// ("Ã¶", "Å‚", "Ä›", "Å¾"). Also "â€" (punctuation), C1 controls and U+FFFD.
// "Âge" or "Åsa" have a letter after the capital, not a continuation byte.
const CP1252_CONTINUATION = '\\u0080-\\u00BF\\u20AC\\u201A\\u0192\\u201E\\u2026\\u2020\\u2021\\u02C6\\u2030\\u0160\\u2039\\u0152\\u017D\\u2018\\u2019\\u201C\\u201D\\u2022\\u2013\\u2014\\u02DC\\u2122\\u0161\\u203A\\u0153\\u017E\\u0178'
const MOJIBAKE = new RegExp(`[\\u00C2-\\u00C5][${CP1252_CONTINUATION}]|\\u00E2\\u20AC|[\\u0080-\\u009F]|\\uFFFD`)
// UTF-8 read as cp1250: a lead byte shown as Â Ă Ä Ĺ followed by a symbol of the cp1250 upper half
// ("Ĺ‚" for "ł", "Ĺ›" for "ś", "Ă¤" for "ä"). Romanian upper case Ă is a letter, so Ă before
// punctuation that closes a word (… ’ ” ») is not counted. No-break space and soft hyphen are left out
// in both code pages: they follow real letters in typeset text.
const CP1250_SYMBOLS = '\\u20AC\\u201A\\u201E\\u2020\\u2021\\u2030\\u2039\\u2018\\u201C\\u2022\\u2013\\u2014\\u2122\\u203A\\u02C7\\u02D8\\u00A4\\u00A6\\u00A7\\u00A8\\u00A9\\u00AB\\u00AC\\u00AE\\u00B0\\u00B1\\u02DB\\u00B4\\u00B5\\u00B6\\u00B7\\u00B8\\u02DD'
const CP1250_CLOSERS = '\\u2026\\u2019\\u201D\\u00BB'
const MOJIBAKE_CP1250 = new RegExp(`[\\u00C2\\u00C4\\u0139][${CP1250_SYMBOLS}${CP1250_CLOSERS}]|\\u0102[${CP1250_SYMBOLS}]`)
// UTF-8 read as cp1251: Р or С (lead bytes D0, D1) followed by a symbol of the cp1251 upper half or a
// Cyrillic letter outside the target language's alphabet ("Рџ" for "П", "Р°" for "а", "СЂ" for "р").
// Real text has Р/С before quotes and dashes («СССР», ОС—Linux), so a value needs two pairs, one of
// them not typographic punctuation; a mis-decoded word gives one pair per letter.
const CP1251_SYMBOLS = '\\u201A\\u201E\\u2026\\u2020\\u2021\\u20AC\\u2030\\u2039\\u2018\\u2019\\u201C\\u201D\\u2022\\u2013\\u2014\\u2122\\u203A\\u00A4\\u00A6\\u00A7\\u00A9\\u00AB\\u00AC\\u00AE\\u00B0\\u00B1\\u00B5\\u00B6\\u00B7\\u2116\\u00BB'
const CP1251_PUNCTUATION = '\u00BB\u00AB\u201D\u201C\u201E\u2019\u2018\u2026\u2014\u2013\u2039\u203A'
const CP1251_LETTERS = 'ЂђЃѓЉљЊњЌќЋћЏџЈјЅѕЎўІіЇїЄєҐґ'
/** Cyrillic letters outside Russian that belong to the alphabet of a target language */
const CYRILLIC_ALPHABETS: Record<string, string> = {
  uk: 'ІіЇїЄєҐґ',
  be: 'ЎўІі',
  sr: 'ЂђЈјЉљЊњЋћЏџ',
  mk: 'ЃѓЅѕЈјЉљЊњЌќЏџ',
}
const cp1251Patterns = new Map<string, RegExp>()

function cp1251Pattern(locale: string): RegExp {
  const language = localeLanguage(locale)
  const cached = cp1251Patterns.get(language)
  if (cached) return cached
  const own = CYRILLIC_ALPHABETS[language] ?? ''
  const letters = [...CP1251_LETTERS].filter(letter => !own.includes(letter)).join('')
  const pattern = new RegExp(`[\\u0420\\u0421][${CP1251_SYMBOLS}${letters}]`, 'g')
  cp1251Patterns.set(language, pattern)
  return pattern
}

function cp1251Mojibake(text: string, locale: string): string | undefined {
  const pairs = [...text.matchAll(cp1251Pattern(locale))].map(match => match[0])
  if (pairs.length < 2) return undefined
  return pairs.find(pair => !CP1251_PUNCTUATION.includes(pair.slice(1)))
}

/** First mis-decoded character sequence in `text` for the target locale. */
function mojibake(text: string, locale: string): string | undefined {
  return (MOJIBAKE.exec(text) ?? MOJIBAKE_CP1250.exec(text))?.[0] ?? cp1251Mojibake(text, locale)
}

export interface QaValueContext {
  sourceLocale: string
  targetLocale: string
  /** Source file interpolation (`config.interpolation`) */
  sourceInterpolation: InterpolationConfig
  /** Output format interpolation and vue-i18n handling */
  output: OutputInterpolationConfig
  pipePlurals: PipePluralMode
  pluralForms?: Record<string, PluralForm[]>
  pluralDecimals?: PluralDecimals
  /** Ids of count messages whose source has one form (`oneFormCountMessages`) */
  countMessages?: ReadonlySet<string>
  /** Placeholders that hold the count (`output.countVariables`); default `count` and `n` */
  countVariables?: readonly string[]
  glossary: Record<string, Record<string, string>>
  qa: QaConfig
  /** Source-language words for the `leftover` check; `checkLocale` builds it */
  leftover?: LeftoverIndex
  /** Outputs of the same entry in other target locales, for the `leftover` check and the `unchanged` evidence */
  otherTargets?: (id: string) => string[]
  /** Translations of the locale by source, for the `inconsistent` check; `checkLocale` builds it */
  consistency?: ConsistencyIndex
}

interface ValueParts {
  variables: string[]
  literals: string[]
  links: string[]
  markup: string[]
  pipeForms: number
  /** Text without placeholders, literals, links and markup */
  plain: string
  /** First letter when the value starts with a word (not with a placeholder, an abbreviation or a code) */
  leadingLetter?: string
}

/** All caps (two or more letters) or with a digit: an abbreviation or a model code */
function isCode(word: string): boolean {
  if (/\p{N}/u.test(word)) return true
  const letters = word.match(/\p{L}/gu) ?? []
  return letters.length >= 2 && word === word.toUpperCase() && word !== word.toLowerCase()
}

function parts(value: string, interpolation: InterpolationConfig, protect: boolean): ValueParts {
  const { tokenized, tokens } = tokenize(value, interpolation, { protectVueI18nSyntax: protect })
  return tokenizedParts(tokenized, tokens, value)
}

/** Parts of a tokenized value (`<x id="n">…</x>`); `tokens` are its variables, `raw` the value before tokenizing */
function tokenizedParts(tokenized: string, tokens: ReadonlyMap<number, string>, raw: string): ValueParts {
  const variables = [...tokens.values()]
  const protectedTexts = parseTokens(tokenized)
    .filter(token => !tokens.has(Number(token.id)))
    .map(token => token.name.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'))
  const withMarkers = tokenized.replace(/<x id="\d+">[^<]*<\/x>/g, '\u0000')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  const plainWithMarkup = withMarkers.replace(/\u0000/g, ' ')
  const leadText = withMarkers.replace(MARKUP, '').replace(/^[\s\p{P}\p{S}]+/u, '')
  const lead = leadText[0]
  const leadWord = /^[\p{L}\p{M}\p{N}]+/u.exec(leadText)?.[0] ?? ''
  return {
    variables,
    literals: protectedTexts.filter(text => VUE_LITERAL.test(text)),
    links: detectLinkedMessages(raw).map(link => link.raw),
    markup: plainWithMarkup.match(MARKUP) ?? [],
    pipeForms: countPipePluralForms(tokenized),
    plain: plainWithMarkup.replace(MARKUP, ' '),
    ...(lead !== undefined && /\p{L}/u.test(lead) && !isCode(leadWord) && { leadingLetter: lead }),
  }
}

/** Items of `left` not matched one-to-one in `right`. */
function difference(left: readonly string[], right: readonly string[]): string[] {
  const counts = new Map<string, number>()
  for (const item of right) counts.set(item, (counts.get(item) ?? 0) + 1)
  return left.filter((item) => {
    const count = counts.get(item) ?? 0
    if (count === 0) return true
    counts.set(item, count - 1)
    return false
  })
}

type InflectionGroup = 'slavic' | 'agglutinative' | 'default'

/** Stem and suffix limits per language group; words of three letters or fewer stay whole in every group */
const INFLECTION: Record<InflectionGroup, { minStem: number; dropped: number; added: number; fleetingVowel: boolean }> = {
  slavic: { minStem: 4, dropped: 2, added: 4, fleetingVowel: true },
  agglutinative: { minStem: 4, dropped: 2, added: 8, fleetingVowel: false },
  default: { minStem: 4, dropped: 2, added: 3, fleetingVowel: false },
}
const INFLECTION_GROUPS: Record<string, InflectionGroup> = {
  cs: 'slavic', sk: 'slavic', pl: 'slavic', ru: 'slavic', uk: 'slavic', bg: 'slavic', hr: 'slavic', sr: 'slavic', sl: 'slavic',
  tr: 'agglutinative', fi: 'agglutinative', hu: 'agglutinative', et: 'agglutinative',
}
const SHORT_WORD = 3
const DEFAULT_ADDED = INFLECTION.default.added
const VOWELS = /[aeiouyáéíóúýěůąęôäöüаеёиоуыэюяіїє]/iu

function inflectionGroup(locale: string): InflectionGroup {
  return INFLECTION_GROUPS[localeLanguage(locale)] ?? 'default'
}

function stemPattern(letters: readonly string[], rule: (typeof INFLECTION)[InflectionGroup]): string {
  if (letters.length <= SHORT_WORD) return `${escapeRegExp(letters.join(''))}\\p{L}{0,${DEFAULT_ADDED}}`
  const stemLength = letters.length > rule.minStem ? Math.max(rule.minStem, letters.length - rule.dropped) : letters.length
  const dropped = letters.length - stemLength
  return `${escapeRegExp(letters.slice(0, stemLength).join(''))}\\p{L}{0,${dropped + rule.added}}`
}

/**
 * Word pattern: the word minus a few final letters, then a few letters, with limits per language group.
 * Slavic words that end in a vowel and a consonant may also drop that vowel (cs `zámek`, `zámku`).
 */
function inflectedWord(word: string, group: InflectionGroup): string {
  const rule = INFLECTION[group]
  const letters = [...word]
  const pattern = stemPattern(letters, rule)
  const last = letters.length - 1
  if (!rule.fleetingVowel || letters.length <= SHORT_WORD || VOWELS.test(letters[last]!) || !VOWELS.test(letters[last - 1]!)) return pattern
  return `(?:${pattern}|${stemPattern([...letters.slice(0, last - 1), letters[last]!], rule)})`
}

/** Whether `text` contains `term`, each word possibly inflected as the language of `locale` allows. */
export function containsInflected(text: string, term: string, locale: string): boolean {
  const group = inflectionGroup(locale)
  return inflectedTermPattern(term, word => inflectedWord(word, group), group)?.test(text) ?? false
}

function letterCase(letter: string): 'upper' | 'lower' | undefined {
  if (letter.toUpperCase() === letter.toLowerCase()) return undefined
  return letter === letter.toUpperCase() ? 'upper' : 'lower'
}

export interface TextWarningContext {
  targetLocale: string
  /** Interpolation of the tokenized values; `flagTranslation` compares `unchangedAllowlist` with the detokenized source */
  interpolation?: InterpolationConfig
  glossary: Record<string, Record<string, string>>
  qa: QaConfig
}

/** Evidence for an unchanged value, computed only for unchanged values */
export interface UnchangedEvidence {
  /** Another translation of the same source in this locale (`ConsistencyIndex.translatedElsewhere`) */
  sameSource?: () => OtherTranslation | undefined
  /** Other target locales with a value for the entry, and how many of them keep it unchanged */
  otherLocales?: () => { unchanged: number; total: number }
}

type TextFinding = { check: QaCheck; message: string; severity?: QaSeverity }

/**
 * `unchanged` finding: a warning that names the translation of the same source elsewhere in the locale,
 * an `info` when most other locales keep the value too (an international word), otherwise as configured.
 */
function unchangedFinding(qa: QaConfig, evidence: UnchangedEvidence | undefined): TextFinding {
  const elsewhere = evidence?.sameSource?.()
  if (elsewhere) {
    return { check: 'unchanged', message: `same as the source; the same source is translated as "${elsewhere.translation}" in ${elsewhere.count} other values` }
  }
  const share = qa.unchanged?.internationalShare ?? DEFAULT_INTERNATIONAL_SHARE
  const others = share < 1 ? evidence?.otherLocales?.() : undefined
  if (others && others.total >= MIN_OTHER_LOCALES && others.unchanged / others.total >= share) {
    return { check: 'unchanged', message: `same as the source (also in ${others.unchanged} of ${others.total} other locales)`, severity: 'info' }
  }
  return { check: 'unchanged', message: 'same as the source' }
}

/** The warning checks that only look at text: glossary, unchanged, length, capitalization, encoding. */
function textWarnings(
  sourceValue: string,
  /** Source as written in the source file, for `unchangedAllowlist` */
  rawSource: string,
  target: string,
  source: ValueParts,
  output: ValueParts,
  ctx: TextWarningContext,
  evidence?: UnchangedEvidence,
): TextFinding[] {
  const findings: TextFinding[] = []
  const terms = filterGlossary(ctx.glossary, ctx.targetLocale, [source.plain])
  const absent = Object.entries(terms).filter(([, translation]) => !containsInflected(output.plain, translation, ctx.targetLocale))
  if (absent.length > 0) {
    findings.push({ check: 'glossary', message: absent.map(([term, translation]) => `"${term}" should be "${translation}"`).join('; ') })
  }

  const allowlist = localeListFor(ctx.qa.unchangedAllowlist, ctx.targetLocale)
  if (isExactEcho(source.plain, output.plain) && !allowlist.includes(rawSource) && ctx.qa.severity?.unchanged !== 'off') {
    findings.push(unchangedFinding(ctx.qa, evidence))
  }

  const sourceLength = source.plain.trim().length
  if (sourceLength >= MIN_LENGTH_FOR_RATIO) {
    const ratio = output.plain.trim().length / sourceLength
    const { min, max } = ctx.qa.lengthRatio ?? DEFAULT_LENGTH_RATIO
    if (ratio < min || ratio > max) {
      findings.push({ check: 'length', message: `length ratio ${ratio.toFixed(2)} outside ${min} to ${max}` })
    }
  }

  const sourceLetter = source.leadingLetter
  const targetLetter = output.leadingLetter
  if (sourceLetter !== undefined && targetLetter !== undefined) {
    const expected = letterCase(sourceLetter)
    const actual = letterCase(targetLetter)
    if (expected !== undefined && actual !== undefined && expected !== actual) {
      findings.push({ check: 'capitalization', message: `starts with ${actual} case, the source with ${expected} case` })
    }
  }

  const misDecoded = mojibake(target, ctx.targetLocale)
  if (misDecoded !== undefined && mojibake(sourceValue, ctx.targetLocale) === undefined) {
    findings.push({ check: 'encoding', message: `mis-decoded characters "${misDecoded}"` })
  }

  return findings
}

/** Locale-wide evidence for the flagged review pass, by request id */
export interface FlagSignals {
  id: string
  /** `inconsistent` flag and `unchanged` evidence: the translations of the locale by source (`consistencyIndexForLocale`) */
  consistency?: ConsistencyIndex
  /** `unchanged` evidence: other target locales with a value for the entry and how many keep it unchanged */
  unchangedElsewhere?: () => { unchanged: number; total: number }
}

/** Source-language words of a locale for the `leftover` flag of the review pass */
export interface LeftoverFlagContext {
  index: LeftoverIndex
  /** Outputs of the same entry in other target locales */
  otherTargets?: readonly string[]
}

/**
 * Warning checks on one tokenized translation of the AI adapter (`<x id="n">…</x>` placeholders),
 * for the flagged review pass. Checks with severity `off` or `info` are skipped, except `leftover` and
 * `inconsistent`: they default to `info` because they are noisy as a CI gate, but as a review trigger a
 * false positive only costs one review item, so they flag at any severity except `off`.
 */
export function flagTranslation(
  sourceTokenized: string,
  translationTokenized: string,
  ctx: TextWarningContext,
  leftover?: LeftoverFlagContext,
  signals?: FlagSignals,
): Array<{ check: QaCheck; message: string }> {
  const unescape = (value: string): string => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  const variables = (value: string): Map<number, string> => new Map(parseTokens(value).map(token => [Number(token.id), token.name]))
  const source = tokenizedParts(sourceTokenized, variables(sourceTokenized), unescape(sourceTokenized))
  const output = tokenizedParts(translationTokenized, variables(translationTokenized), unescape(translationTokenized))
  const rawSource = ctx.interpolation ? detokenize(sourceTokenized, ctx.interpolation) : unescape(sourceTokenized)
  const consistency = signals?.consistency
  const evidence: UnchangedEvidence = {
    ...(consistency && signals && { sameSource: () => consistency.translatedElsewhere(signals.id, source.plain) }),
    ...(signals?.unchangedElsewhere && { otherLocales: signals.unchangedElsewhere }),
  }
  const findings: Array<{ check: QaCheck; message: string }> = textWarnings(sourceTokenized, rawSource, translationTokenized, source, output, ctx, evidence)
    .filter((finding) => {
      const configured = ctx.qa.severity?.[finding.check] ?? DEFAULT_SEVERITY[finding.check]
      const severity = configured === 'off' ? 'off' : finding.severity ?? configured
      return severity !== 'off' && severity !== 'info'
    })
    .map(({ check, message }) => ({ check, message }))
  if (leftover && ctx.qa.severity?.leftover !== 'off' && !isExactEcho(source.plain, output.plain)) {
    const words = leftover.index.find(source.plain, output.plain, leftover.otherTargets)
    if (words.length > 0) findings.push({ check: 'leftover', message: `source-language words: ${words.join(', ')}` })
  }
  if (signals?.consistency && ctx.qa.severity?.inconsistent !== 'off') {
    const reference = signals.consistency.inconsistent(signals.id, output.plain)
    if (reference) findings.push({ check: 'inconsistent', message: inconsistentMessage(reference) })
  }
  return findings
}

function inconsistentMessage(reference: OtherTranslation): string {
  return `same source is translated as "${reference.translation}" in ${reference.count} other values`
}

/** Findings for one output value, without location fields. */
export function checkValue(
  entry: TranslationEntry,
  target: string,
  ctx: QaValueContext,
  parsed?: { source: ValueParts; output: ValueParts },
): Array<{ check: QaCheck; message: string; words?: string[]; severity?: QaSeverity }> {
  const findings: Array<{ check: QaCheck; message: string; words?: string[]; severity?: QaSeverity }> = []
  const protect = ctx.output.protectVueI18nSyntax === true
  const source = parsed?.source ?? parts(entry.value, ctx.sourceInterpolation, protect)
  const output = parsed?.output ?? parts(target, ctx.output, protect)

  if (target.trim().length === 0) {
    findings.push({ check: 'empty', message: 'value is empty' })
    return findings
  }

  // Sets, not counts: plural forms may repeat or leave out a placeholder
  const unique = (items: string[]): string[] => [...new Set(items)]
  const placeholderIssues = [
    ...difference(unique(source.variables), output.variables).map(name => `placeholder {${name}} missing`),
    ...difference(unique(output.variables), source.variables).map(name => `placeholder {${name}} extra`),
    ...difference(unique(source.links), output.links).map(link => `linked message ${link} missing`),
    ...difference(unique(output.links), source.links).map(link => `linked message ${link} extra`),
    ...difference(source.markup, output.markup).map(tag => `tag ${tag} missing`),
    ...difference(output.markup, source.markup).map(tag => `tag ${tag} extra`),
  ]
  if (placeholderIssues.length > 0) findings.push({ check: 'placeholders', message: placeholderIssues.join('; ') })

  if (protect) {
    const escape = ctx.output.escapeLiteral
    // Brace escapes the emitter writes itself (`{'{'}`) are not invented literals
    const isEmitterEscape = (literal: string): boolean => escape !== undefined && escape(literal.slice(2, -2)) === literal
    const invented = difference(output.literals, source.literals).filter(literal => !isEmitterEscape(literal))
    const missing = difference(source.literals, output.literals)
    const issues = [
      ...invented.map(literal => `literal ${literal} is not in the source`),
      ...missing.map(literal => `literal ${literal} missing`),
    ]
    if (issues.length > 0) findings.push({ check: 'literal', message: issues.join('; ') })
  }

  if (ctx.output.pipePlurals && entry.pluralForm === undefined) {
    const countMessage = source.pipeForms === 1 && ctx.countMessages?.has(entryId(entry)) === true
    const expected = pipePluralTarget(source.pipeForms, {
      mode: ctx.pipePlurals,
      sourceLocale: ctx.sourceLocale,
      targetLocale: ctx.targetLocale,
      ...(ctx.pluralForms ? { overrides: ctx.pluralForms } : {}),
      ...(ctx.pluralDecimals ? { decimals: ctx.pluralDecimals } : {}),
    }, countMessage)
    // A count message with equal forms is written as one form
    const collapsed = countMessage && output.pipeForms === 1
    if (output.pipeForms !== expected.forms && !collapsed) {
      const categories = expected.categories ? ` (${expected.categories.join(' | ')})` : ''
      const forms = countMessage && expected.forms > 1 ? `1 or ${expected.forms}` : `${expected.forms}`
      findings.push({ check: 'pipe-plurals', message: `expected ${forms} plural form(s)${categories}, got ${output.pipeForms}` })
    }
  }

  // A wrong number of forms is a `pipe-plurals` error; the forms are compared only when the number fits
  if (ctx.output.pipePlurals && output.pipeForms >= 2 && !findings.some(finding => finding.check === 'pipe-plurals')) {
    const issues = pluralFormIssues(entry, target, ctx)
    if (issues.length > 0) findings.push({ check: 'plural-forms', message: issues.join('; ') })
  }

  if (entry.maxLength !== undefined && target.length > entry.maxLength) {
    findings.push({ check: 'max-length', message: `${target.length} characters, limit is ${entry.maxLength}` })
  }

  const id = entryId(entry)
  const consistency = ctx.consistency
  const otherTargets = ctx.otherTargets
  findings.push(...textWarnings(entry.value, entry.value, target, source, output, ctx, {
    ...(consistency && { sameSource: () => consistency.translatedElsewhere(id, source.plain) }),
    ...(otherTargets && { otherLocales: () => countUnchanged(source.plain, otherTargets(id), ctx.output, protect) }),
  }))

  if (ctx.leftover && !isExactEcho(source.plain, output.plain)) {
    const words = ctx.leftover.find(source.plain, output.plain, ctx.otherTargets?.(entryId(entry)))
    if (words.length > 0) findings.push({ check: 'leftover', message: `source-language words: ${words.join(', ')}`, words })
  }

  if (ctx.consistency && ctx.qa.severity?.inconsistent !== 'off') {
    const reference = ctx.consistency.inconsistent(id, output.plain)
    if (reference) findings.push({ check: 'inconsistent', message: inconsistentMessage(reference) })
  }

  return findings
}

/**
 * `leftover` index of one locale from every source entry and its existing output, as `checkLocale`
 * builds it; the engine passes it to the flagged review pass.
 */
export function leftoverIndexForLocale(
  entries: readonly TranslationEntry[],
  outputs: ReadonlyMap<string, string>,
  ctx: Pick<QaValueContext, 'sourceLocale' | 'targetLocale' | 'sourceInterpolation' | 'output' | 'glossary' | 'qa'>,
): LeftoverIndex {
  const protect = ctx.output.protectVueI18nSyntax === true
  const values = entries.filter(entry => !entry.isRaw).map((entry) => {
    const target = outputs.get(entryId(entry))
    return {
      source: parts(entry.value, ctx.sourceInterpolation, protect).plain,
      ...(target !== undefined && { target: parts(target, ctx.output, protect).plain }),
    }
  })
  return buildLeftoverIndex(values, ctx)
}

function countUnchanged(sourcePlain: string, others: readonly string[], output: OutputInterpolationConfig, protect: boolean): { unchanged: number; total: number } {
  return { unchanged: others.filter(other => isExactEcho(sourcePlain, parts(other, output, protect).plain)).length, total: others.length }
}

/** Other target locales with a value for the entry and how many of them keep it unchanged, for the flagged review pass. */
export function unchangedInOtherLocales(
  entry: TranslationEntry,
  others: readonly string[],
  ctx: Pick<QaValueContext, 'sourceInterpolation' | 'output'>,
): { unchanged: number; total: number } {
  const protect = ctx.output.protectVueI18nSyntax === true
  return countUnchanged(parts(entry.value, ctx.sourceInterpolation, protect).plain, others, ctx.output, protect)
}

/**
 * `inconsistent` index of one locale from every source entry and its existing output, as `checkLocale`
 * builds it; the engine passes it to the flagged review pass.
 */
export function consistencyIndexForLocale(
  entries: readonly TranslationEntry[],
  outputs: ReadonlyMap<string, string>,
  ctx: Pick<QaValueContext, 'sourceInterpolation' | 'output' | 'qa'>,
): ConsistencyIndex {
  const protect = ctx.output.protectVueI18nSyntax === true
  return buildConsistencyIndex(entries.filter(entry => !entry.isRaw).map((entry) => {
    const target = outputs.get(entryId(entry))
    return { entry, id: entryId(entry), source: parts(entry.value, ctx.sourceInterpolation, protect), output: target === undefined ? undefined : parts(target, ctx.output, protect), target }
  }), ctx)
}

function buildConsistencyIndex(
  values: ReadonlyArray<{ entry: TranslationEntry; id: string; source: ValueParts; output?: ValueParts; target?: string }>,
  ctx: Pick<QaValueContext, 'qa'>,
): ConsistencyIndex {
  return ConsistencyIndex.build(values.map(({ entry, id, source, output, target }) => ({
    id,
    source: source.plain,
    ...(entry.context !== undefined && { context: entry.context }),
    ...(entry.pluralForm !== undefined && { pluralForm: entry.pluralForm }),
    ...(entry.contextVariant !== undefined && { contextVariant: entry.contextVariant }),
    ...(output && target !== undefined && { target: { raw: target, plain: output.plain } }),
  })), ctx.qa.inconsistent?.minOccurrences)
}

function buildLeftoverIndex(
  values: ReadonlyArray<{ source: string; target?: string }>,
  ctx: Pick<QaValueContext, 'sourceLocale' | 'targetLocale' | 'glossary' | 'qa'>,
): LeftoverIndex {
  return LeftoverIndex.build(values, {
    sourceLocale: ctx.sourceLocale,
    options: {
      ...(ctx.qa.leftover?.minLength !== undefined && { minLength: ctx.qa.leftover.minLength }),
      ignore: localeListFor(ctx.qa.leftover?.ignore, ctx.targetLocale),
    },
    allowlist: localeListFor(ctx.qa.unchangedAllowlist, ctx.targetLocale),
    glossary: ctx.glossary[ctx.targetLocale] ?? {},
  })
}

/** Checks every entry that has an output value; returns findings with their severity. */
export function checkLocale(
  entries: readonly TranslationEntry[],
  outputs: ReadonlyMap<string, string>,
  ctx: QaValueContext,
  /** Report only these entry ids; the `leftover` index still uses every entry */
  reportIds?: ReadonlySet<string>,
): { findings: QaFinding[]; checked: number; missing: number } {
  const findings: QaFinding[] = []
  let checked = 0
  let missing = 0
  const protect = ctx.output.protectVueI18nSyntax === true
  const values = entries.filter(entry => !entry.isRaw).map((entry) => {
    const id = entryId(entry)
    const target = outputs.get(id)
    return {
      entry,
      id,
      target,
      source: parts(entry.value, ctx.sourceInterpolation, protect),
      output: target === undefined ? undefined : parts(target, ctx.output, protect),
    }
  })
  const valueCtx: QaValueContext = { ...ctx }
  if (!ctx.leftover && ctx.qa.severity?.leftover !== 'off') {
    valueCtx.leftover = buildLeftoverIndex(values.map(value => ({ source: value.source.plain, ...(value.output && { target: value.output.plain }) })), ctx)
  }
  const consistencyNeeded = ctx.qa.severity?.inconsistent !== 'off' || ctx.qa.severity?.unchanged !== 'off'
  if (!ctx.consistency && consistencyNeeded) valueCtx.consistency = buildConsistencyIndex(values, ctx)
  for (const { entry, id, target, source, output } of values) {
    if (reportIds && !reportIds.has(id)) continue
    if (target === undefined || output === undefined) {
      missing++
      continue
    }
    checked++
    for (const finding of checkValue(entry, target, valueCtx, { source, output })) {
      const configured = ctx.qa.severity?.[finding.check] ?? DEFAULT_SEVERITY[finding.check]
      if (configured === 'off') continue
      const severity = finding.severity ?? configured
      findings.push({
        locale: ctx.targetLocale,
        namespace: entry.namespace,
        key: entry.key,
        id,
        ...(entry.pluralForm !== undefined && { pluralForm: entry.pluralForm }),
        ...(entry.contextVariant !== undefined && { contextVariant: entry.contextVariant }),
        check: finding.check,
        severity,
        message: finding.message,
        ...(finding.words && { words: finding.words }),
        source: entry.value,
        target,
      })
    }
  }
  return { findings, checked, missing }
}

/** Words behind `leftover` findings, inflected forms together; most findings first, then by word. */
export function leftoverWordCounts(findings: readonly QaFinding[], sourceLocale: string): LeftoverWordCount[] {
  const counts = new Map<string, { word: string; findings: number; locales: Set<string> }>()
  for (const finding of findings) {
    if (finding.check !== 'leftover') continue
    const seen = new Set<string>()
    for (const word of finding.words ?? []) {
      const key = stemWord(normalizeWord(word), sourceLocale)
      if (seen.has(key)) continue
      seen.add(key)
      const count = counts.get(key) ?? { word, findings: 0, locales: new Set<string>() }
      count.findings++
      count.locales.add(finding.locale)
      counts.set(key, count)
    }
  }
  return [...counts.values()]
    .map(({ word, findings: total, locales }) => ({ word, findings: total, locales: [...locales].sort() }))
    .sort((a, b) => b.findings - a.findings || a.word.localeCompare(b.word))
}

/**
 * Findings for values of a hand-written locale the output parser could not map to the entries (`unmapped`): a
 * plural value with an unexpected number of forms is reported by `pipe-plurals`. Values of another shape or
 * type are counted as checked without a finding.
 */
export function checkUnmapped(
  unmapped: ReadonlyArray<{ entry: TranslationEntry; value: unknown }>,
  ctx: Pick<QaValueContext, 'targetLocale' | 'qa'>,
  reportIds?: ReadonlySet<string>,
): { findings: QaFinding[]; checked: number } {
  const findings: QaFinding[] = []
  const reported = unmapped.filter(({ entry }) => !reportIds || reportIds.has(entryId(entry)))
  const plurals = new Map<string, Array<{ entry: TranslationEntry; value: unknown }>>()
  for (const item of reported) {
    if (item.entry.pluralForm === undefined || typeof item.value !== 'string') continue
    const group = `${item.entry.namespace}::${item.entry.baseKey}::${item.entry.contextVariant ?? ''}`
    plurals.set(group, [...plurals.get(group) ?? [], item])
  }
  const configured = ctx.qa.severity?.['pipe-plurals'] ?? DEFAULT_SEVERITY['pipe-plurals']
  for (const group of plurals.values()) {
    const first = group[0]
    if (first === undefined || configured === 'off' || typeof first.value !== 'string') continue
    const all = group.length
    const source = group.filter(item => !item.entry.generated).length
    const expected = source > 0 && source < all ? `${source} or ${all}` : `${all}`
    findings.push({
      locale: ctx.targetLocale,
      namespace: first.entry.namespace,
      key: first.entry.key,
      id: entryId(first.entry),
      ...(first.entry.pluralForm !== undefined && { pluralForm: first.entry.pluralForm }),
      ...(first.entry.contextVariant !== undefined && { contextVariant: first.entry.contextVariant }),
      check: 'pipe-plurals',
      severity: configured,
      message: `expected ${expected} plural form(s), got ${first.value.split(' | ').length}`,
      source: group.filter(item => !item.entry.generated).map(item => item.entry.value).join(' | '),
      target: first.value,
    })
  }
  return { findings, checked: reported.length }
}

export const DEFAULT_PLURAL_FORMS_RATIO = 0.4
const PLURAL_PROBES = Array.from({ length: 201 }, (_, index) => index)
// Sentence end: `.`, `!`, `?` or `。` followed by whitespace or the end
const SENTENCE_END = /[.!?。](?=\s|$)/u

interface FormCategory {
  label: string
  /** The category matches exactly one integer, so the form may leave out the count */
  single: boolean
}

/**
 * Categories of `locale` (`output.pluralForms` and `pluralDecimals` applied); `withZero`: 0 has a form of its own.
 * A `zero` the locale's CLDR rules never select (added by an override) is the form for 0; a CLDR `zero` is probed
 * like the other categories (lv: 0, 10 to 20, 30, ...).
 */
function localeCategories(locale: string, ctx: QaValueContext, withZero: boolean): FormCategory[] {
  const rules = new Intl.PluralRules(locale)
  const probes = withZero ? PLURAL_PROBES.slice(1) : PLURAL_PROBES
  const matches = (category: string): number => probes.filter(count => rules.select(count) === category).length
  return pipePluralFormsFor(locale, {
    ...(ctx.pluralForms ? { overrides: ctx.pluralForms } : {}),
    ...(ctx.pluralDecimals ? { decimals: ctx.pluralDecimals } : {}),
  }).map(category => ({
    label: category,
    single: category === 'zero' && PLURAL_PROBES.every(count => rules.select(count) !== 'zero') ? true : matches(category) === 1,
  }))
}

/**
 * Category of each pipe form of a value in `locale`: the locale's categories (`'cldr'`, with a leading zero form
 * when there is one form more), or vue-i18n's default rule for 2 (`one | other`) and 3 forms (`zero | one | other`).
 * Undefined when the number of forms fits neither; `pipe-plurals` reports that.
 */
function pipeFormCategories(forms: number, locale: string, ctx: QaValueContext): FormCategory[] | undefined {
  const zero = { label: 'zero', single: true }
  const cldr = localeCategories(locale, ctx, false)
  if (ctx.pipePlurals === 'cldr') {
    if (forms === cldr.length) return cldr
    if (forms === cldr.length + 1) return [zero, ...localeCategories(locale, ctx, true)]
  }
  if (forms === 2) return [{ label: 'one', single: true }, { label: 'other', single: false }]
  if (forms === 3) return [zero, { label: 'one', single: true }, { label: 'other', single: false }]
  if (forms === cldr.length) return cldr
  return undefined
}

interface FormProblems {
  name: string
  label: string
  /** The category matches exactly one integer */
  single: boolean
  /** Name of the form with more sentences, when this one has fewer */
  fewerSentencesThan?: string
  /** Name of the longest form, when this one is much shorter (also for a single-integer form) */
  shorterThan?: string
  /** Placeholders other forms of the value have; a single-integer form may leave out the count */
  missing: string[]
}

/** Problems of each form of a pipe plural value in `locale`, before the source is taken into account. */
function formProblems(value: string, interpolation: InterpolationConfig, locale: string, ctx: QaValueContext): FormProblems[] | undefined {
  const { tokenized, tokens } = tokenize(value, interpolation, { protectVueI18nSyntax: ctx.output.protectVueI18nSyntax === true })
  const texts = splitPipePluralForms(tokenized)
  if (texts.length < 2) return undefined
  const categories = pipeFormCategories(texts.length, locale, ctx)
  if (categories === undefined) return undefined
  const forms = texts.map((text, index) => {
    const plain = tokenizedParts(text, tokens, text).plain.replace(/\s+/g, ' ').trim()
    const label = categories[index]?.label ?? 'other'
    return {
      name: `form ${index + 1} (${label})`,
      label,
      single: categories[index]?.single === true,
      variables: new Set(parseTokens(text).flatMap(token => tokens.get(Number(token.id)) ?? [])),
      sentences: plain.split(SENTENCE_END).filter(sentence => sentence.trim().length > 0).length,
      length: plain.length,
    }
  })
  const ratio = ctx.qa.pluralForms?.minLengthRatio ?? DEFAULT_PLURAL_FORMS_RATIO
  const mostSentences = forms.reduce((best, form) => form.sentences > best.sentences ? form : best)
  const longest = forms.reduce((best, form) => form.length > best.length ? form : best)
  const countVariables = ctx.countVariables ?? DEFAULT_COUNT_VARIABLES
  const all = new Set(forms.flatMap(form => [...form.variables]))
  // Short values vary a lot in length between forms ("{count} ملف"); as in the `length` check
  const compareLength = longest.length >= MIN_LENGTH_FOR_RATIO
  return forms.map(form => ({
    name: form.name,
    label: form.label,
    single: form.single,
    ...(form.sentences < mostSentences.sentences && { fewerSentencesThan: mostSentences.name }),
    ...(compareLength && form.length < longest.length * ratio && { shorterThan: longest.name }),
    missing: [...all].filter(name => !form.variables.has(name) && !(form.single && countVariables.includes(name))),
  }))
}

/**
 * Forms of one pipe plural value that lost content: fewer sentences than another form, text much shorter than the
 * longest form, or other placeholders. A form whose category matches exactly one integer may leave out the count
 * and be short ("None", "One"). A problem the source's form of the same category already has is not
 * reported, since the source's forms differ the same way; a category the source has no form for compares with
 * every source form except zero. A source form that leaves out the count where its own locale allows it (de `one`:
 * "1 Datei") does not excuse a target form without the count.
 */
function pluralFormIssues(entry: TranslationEntry, target: string, ctx: QaValueContext): string[] {
  const forms = formProblems(target, ctx.output, ctx.targetLocale, ctx)
  if (forms === undefined) return []
  // Sentences and length of the source as written; its placeholders with the count exemption of the source locale
  const source = formProblems(entry.value, ctx.sourceInterpolation, ctx.sourceLocale, ctx) ?? []
  // A category the source has no form for (added for the target) compares with every source form except zero
  const counterparts = (label: string): FormProblems[] => {
    const same = source.find(form => form.label === label)
    if (same) return [same]
    return label === 'zero' ? [] : source.filter(form => form.label !== 'zero')
  }
  const issues: string[] = []
  for (const form of forms) {
    const shown = counterparts(form.label)
    if (form.fewerSentencesThan && !shown.some(other => other.fewerSentencesThan)) issues.push(`${form.name} has fewer sentences than ${form.fewerSentencesThan}`)
    else if (form.shorterThan && !form.single && !shown.some(other => other.shorterThan)) issues.push(`${form.name} is much shorter than ${form.shorterThan}`)
    const missing = form.missing.filter(name => !shown.some(other => other.missing.includes(name)))
    if (missing.length > 0) issues.push(`${form.name} lacks ${missing.map(name => `{${name}}`).join(', ')}`)
  }
  return issues
}
