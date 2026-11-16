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
import { pipePluralTarget } from './plurals.js'
import type { PluralDecimals } from './plurals.js'
import type { PipePluralMode } from './plurals.js'
import { countPipePluralForms, detectLinkedMessages, detokenize, parseTokens, tokenize } from './tokenizer.js'

export const DEFAULT_SEVERITY: Record<QaCheck, QaSeverity> = {
  'placeholders': 'error',
  'literal': 'error',
  'pipe-plurals': 'error',
  'max-length': 'error',
  'empty': 'error',
  'glossary': 'warning',
  'unchanged': 'warning',
  'length': 'info',
  'capitalization': 'warning',
  'encoding': 'warning',
  'leftover': 'info',
}

export const DEFAULT_LENGTH_RATIO = { min: 0.3, max: 3 }
const MIN_LENGTH_FOR_RATIO = 10

const VUE_LITERAL = /^\{'(?:[^'\\]|\\.)*'\}$/
const MARKUP = /<\/?[A-Za-z][^<>]*>/g
// UTF-8 read as Windows-1252: a lead byte Â Ã Ä Å (U+0080 to U+017F: Latin-1 and Latin Extended-A)
// followed by a continuation byte, shown as U+0080-U+00BF or the cp1252 characters of 0x80-0x9F
// ("Ã¶", "Å‚", "Ä›", "Å¾"). Also "â€" (punctuation), C1 controls and U+FFFD.
// "Âge" or "Åsa" have a letter after the capital, not a continuation byte.
const CP1252_CONTINUATION = '\\u0080-\\u00BF\\u20AC\\u201A\\u0192\\u201E\\u2026\\u2020\\u2021\\u02C6\\u2030\\u0160\\u2039\\u0152\\u017D\\u2018\\u2019\\u201C\\u201D\\u2022\\u2013\\u2014\\u02DC\\u2122\\u0161\\u203A\\u0153\\u017E\\u0178'
const MOJIBAKE = new RegExp(`[\\u00C2-\\u00C5][${CP1252_CONTINUATION}]|\\u00E2\\u20AC|[\\u0080-\\u009F]|\\uFFFD`)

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
  glossary: Record<string, Record<string, string>>
  qa: QaConfig
  /** Source-language words for the `leftover` check; `checkLocale` builds it */
  leftover?: LeftoverIndex
  /** Outputs of the same entry in other target locales, for the `leftover` check */
  otherTargets?: (id: string) => string[]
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

/** The warning checks that only look at text: glossary, unchanged, length, capitalization, encoding. */
function textWarnings(
  sourceValue: string,
  /** Source as written in the source file, for `unchangedAllowlist` */
  rawSource: string,
  target: string,
  source: ValueParts,
  output: ValueParts,
  ctx: TextWarningContext,
): Array<{ check: QaCheck; message: string }> {
  const findings: Array<{ check: QaCheck; message: string }> = []
  const terms = filterGlossary(ctx.glossary, ctx.targetLocale, [source.plain])
  const absent = Object.entries(terms).filter(([, translation]) => !containsInflected(output.plain, translation, ctx.targetLocale))
  if (absent.length > 0) {
    findings.push({ check: 'glossary', message: absent.map(([term, translation]) => `"${term}" should be "${translation}"`).join('; ') })
  }

  const allowlist = localeListFor(ctx.qa.unchangedAllowlist, ctx.targetLocale)
  if (isExactEcho(source.plain, output.plain) && !allowlist.includes(rawSource)) {
    findings.push({ check: 'unchanged', message: 'same as the source' })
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

  const mojibake = MOJIBAKE.exec(target)
  if (mojibake && !MOJIBAKE.test(sourceValue)) {
    findings.push({ check: 'encoding', message: `mis-decoded characters "${mojibake[0]}"` })
  }

  return findings
}

/** Source-language words of a locale for the `leftover` flag of the review pass */
export interface LeftoverFlagContext {
  index: LeftoverIndex
  /** Outputs of the same entry in other target locales */
  otherTargets?: readonly string[]
}

/**
 * Warning checks on one tokenized translation of the AI adapter (`<x id="n">…</x>` placeholders),
 * for the flagged review pass. Checks with severity `off` or `info` are skipped, except `leftover`:
 * it defaults to `info` because it is noisy as a CI gate, but as a review trigger a false positive
 * only costs one review item, so it flags at any severity except `off`.
 */
export function flagTranslation(
  sourceTokenized: string,
  translationTokenized: string,
  ctx: TextWarningContext,
  leftover?: LeftoverFlagContext,
): Array<{ check: QaCheck; message: string }> {
  const unescape = (value: string): string => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  const variables = (value: string): Map<number, string> => new Map(parseTokens(value).map(token => [Number(token.id), token.name]))
  const source = tokenizedParts(sourceTokenized, variables(sourceTokenized), unescape(sourceTokenized))
  const output = tokenizedParts(translationTokenized, variables(translationTokenized), unescape(translationTokenized))
  const rawSource = ctx.interpolation ? detokenize(sourceTokenized, ctx.interpolation) : unescape(sourceTokenized)
  const findings = textWarnings(sourceTokenized, rawSource, translationTokenized, source, output, ctx)
    .filter((finding) => {
      const severity = ctx.qa.severity?.[finding.check] ?? DEFAULT_SEVERITY[finding.check]
      return severity !== 'off' && severity !== 'info'
    })
  if (leftover && ctx.qa.severity?.leftover !== 'off' && !isExactEcho(source.plain, output.plain)) {
    const words = leftover.index.find(source.plain, output.plain, leftover.otherTargets)
    if (words.length > 0) findings.push({ check: 'leftover', message: `source-language words: ${words.join(', ')}` })
  }
  return findings
}

/** Findings for one output value, without location fields. */
export function checkValue(
  entry: TranslationEntry,
  target: string,
  ctx: QaValueContext,
  parsed?: { source: ValueParts; output: ValueParts },
): Array<{ check: QaCheck; message: string; words?: string[] }> {
  const findings: Array<{ check: QaCheck; message: string; words?: string[] }> = []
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

  if (entry.maxLength !== undefined && target.length > entry.maxLength) {
    findings.push({ check: 'max-length', message: `${target.length} characters, limit is ${entry.maxLength}` })
  }

  findings.push(...textWarnings(entry.value, entry.value, target, source, output, ctx))

  if (ctx.leftover && !isExactEcho(source.plain, output.plain)) {
    const words = ctx.leftover.find(source.plain, output.plain, ctx.otherTargets?.(entryId(entry)))
    if (words.length > 0) findings.push({ check: 'leftover', message: `source-language words: ${words.join(', ')}`, words })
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
  const valueCtx = ctx.leftover || ctx.qa.severity?.leftover === 'off'
    ? ctx
    : { ...ctx, leftover: buildLeftoverIndex(values.map(value => ({ source: value.source.plain, ...(value.output && { target: value.output.plain }) })), ctx) }
  for (const { entry, id, target, source, output } of values) {
    if (reportIds && !reportIds.has(id)) continue
    if (target === undefined || output === undefined) {
      missing++
      continue
    }
    checked++
    for (const finding of checkValue(entry, target, valueCtx, { source, output })) {
      const severity = ctx.qa.severity?.[finding.check] ?? DEFAULT_SEVERITY[finding.check]
      if (severity === 'off') continue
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
