import { localeListFor, severityFor } from './locale-list.js'
import type { InterpolationConfig } from '../types/config.js'
import type { OutputInterpolationConfig } from '../types/emitter.js'
import type { PluralForm, TranslationEntry } from '../types/entry.js'
import type { LeftoverWordCount, QaCheck, QaConfig, QaFinding, QaSeverity } from '../types/qa.js'
import { entryId } from '../utils/composite-key.js'
import { isExactEcho } from './echo.js'
import { LeftoverIndex, normalizeWord, stemWord } from './leftover.js'
import { ConsistencyIndex } from './consistency.js'
import { REVIEW_CHECKS } from './review-memory.js'
import { MIN_LENGTH_FOR_RATIO, runChecks, type UnchangedEvidence } from './checks/registry.js'
import type { OtherTranslation } from './consistency.js'
import { DEFAULT_COUNT_VARIABLES, pipePluralFormsFor, pipePluralTarget } from './plurals.js'
import type { PluralDecimals } from './plurals.js'
import type { PipePluralMode } from './plurals.js'
import type { LinkedMessage } from './tokenizer.js'
import { I18NEXT_LINK_PATTERN, TOKEN_PATTERN, countPipePluralForms, detokenize, isSpaceLiteral, parseTokens, splitPipePluralForms, tokenize } from './tokenizer.js'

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
  'script': 'warning',
  'alphabet': 'warning',
  'leftover': 'info',
  'inconsistent': 'info',
  'quotes': 'warning',
  'invisible': 'warning',
  'uxxxx': 'warning',
  'control': 'warning',
  'entity': 'warning',
  'artefact': 'info',
  'duplicate': 'info',
  'truncation': 'info',
}

export { DEFAULT_INTERNATIONAL_SHARE, DEFAULT_LENGTH_RATIO } from './checks/registry.js'
/** Checks the flagged review records in the lock; newer checks are qa-only so older versions can still read the lock */
const REVIEWABLE: ReadonlySet<QaCheck> = new Set(REVIEW_CHECKS)

const VUE_LITERAL = /^\{'(?:[^'\\]|\\.)*'\}$/
const MARKUP = /<\/?[A-Za-z][^<>]*>/g
export interface QaValueContext {
  entryIdentity?: (entry: TranslationEntry) => string
  authoredBlankIds?: ReadonlySet<string>
  maxLengthValues?: (id: string, target: string) => readonly { value: string; maxLength: number }[]
  sourceCategories?: (id: string) => readonly PluralForm[] | undefined
  targetCategories?: (id: string) => readonly PluralForm[] | undefined
  sourceLocale: string
  targetLocale: string
  /** Source file interpolation (`config.interpolation`) */
  sourceInterpolation: InterpolationConfig
  /** Output format interpolation and vue-i18n handling */
  output: OutputInterpolationConfig
  pipePlurals: PipePluralMode
  pluralForms?: Record<string, PluralForm[]>
  pluralDecimals?: PluralDecimals
  /** Ids of count messages; one form is valid for them (collapsed) */
  countMessages?: ReadonlySet<string>
  /** Expected pipe forms from the runtime group; overrides the count derived from the source */
  pipeExpectation?: (id: string) => { forms: number; categories?: readonly PluralForm[] } | undefined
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
  raw: string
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
  const { tokenized, tokens, linkedMessages } = tokenize(value, interpolation, { protectVueI18nSyntax: protect })
  const format = protect ? 'vue-i18n' : 'i18next'
  return tokenizedParts(tokenized, tokens, value, linkedMessages.filter(link => link.type === format), !protect)
}

/** `@:a.b` and `@:{'a.b'}` are the same link */
function linkIdentity(link: LinkedMessage): string {
  return link.type === 'vue-i18n' ? `@${link.modifier ? `.${link.modifier}` : ''}:${link.key}` : link.raw
}

function unescapeXml(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/** Parts of a tokenized value (`<x id="n">…</x>`); `tokens` are its variables, `raw` the value before tokenizing */
function tokenizedParts(tokenized: string, tokens: ReadonlyMap<number, string>, raw: string, links: readonly LinkedMessage[], i18next: boolean): ValueParts {
  const variables = [...tokens.values()]
  const protectedTexts = parseTokens(tokenized)
    .filter(token => !tokens.has(Number(token.id)))
    .map(token => unescapeXml(token.name))
  const text = unescapeXml(tokenized.replace(TOKEN_PATTERN, '\u0000'))
  const withMarkers = i18next ? text.replace(I18NEXT_LINK_PATTERN, '\u0000') : text
  const plainWithMarkup = withMarkers.replaceAll('\u0000', ' ')
  const leadText = withMarkers.replace(MARKUP, '').replace(/^[\s\p{P}\p{S}]+/u, '')
  const leadWord = /^\p{L}[\p{L}\p{M}\p{N}]*/u.exec(leadText)?.[0]
  return {
    raw,
    variables,
    literals: protectedTexts.filter(text => VUE_LITERAL.test(text) && !isSpaceLiteral(text)),
    links: links.map(linkIdentity),
    markup: plainWithMarkup.match(MARKUP) ?? [],
    pipeForms: countPipePluralForms(tokenized),
    plain: plainWithMarkup.replace(MARKUP, ' '),
    ...(leadWord && !isCode(leadWord) && { leadingLetter: String.fromCodePoint(leadWord.codePointAt(0)!) }),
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

export interface TextWarningContext {
  protectVueI18nSyntax?: boolean
  targetLocale: string
  /** Interpolation of the tokenized values; `flagTranslation` compares `unchangedAllowlist` with the detokenized source */
  interpolation?: InterpolationConfig
  glossary: Record<string, Record<string, string>>
  qa: QaConfig
}

export type { UnchangedEvidence } from './checks/registry.js'

type TextFinding = { check: QaCheck; message: string; severity?: QaSeverity }

/** The qa-stage text checks of the registry: glossary, unchanged, length, capitalization, encoding, quotes, invisible, script, alphabet. */
function textWarnings(
  source: ValueParts,
  target: ValueParts,
  ctx: TextWarningContext,
  rawSource: string,
  evidence?: UnchangedEvidence,
): TextFinding[] {
  return runChecks('qa', {
    source, target, targetLocale: ctx.targetLocale, qa: ctx.qa, glossary: ctx.glossary, rawSource, evidence,
  }).map(({ check, message, severity }) => ({ check, message, ...(severity && { severity }) }))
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
  const variables = (value: string): Map<number, string> => new Map(parseTokens(value).map(token => [Number(token.id), token.name]))
  const i18next = ctx.protectVueI18nSyntax === false
  const source = tokenizedParts(sourceTokenized, variables(sourceTokenized), sourceTokenized, [], i18next)
  const output = tokenizedParts(translationTokenized, variables(translationTokenized), translationTokenized, [], i18next)
  const rawSource = ctx.interpolation ? detokenize(sourceTokenized, ctx.interpolation) : unescapeXml(sourceTokenized)
  const consistency = signals?.consistency
  const evidence: UnchangedEvidence = {
    ...(consistency && signals && { sameSource: () => consistency.translatedElsewhere(signals.id, source.plain) }),
    ...(signals?.unchangedElsewhere && { otherLocales: signals.unchangedElsewhere }),
  }
  const findings: Array<{ check: QaCheck; message: string }> = textWarnings(source, output, ctx, rawSource, evidence)
    .filter((finding) => {
      if (!REVIEWABLE.has(finding.check)) return false
      const configured = severityFor(ctx.qa, finding.check, ctx.targetLocale) ?? DEFAULT_SEVERITY[finding.check]
      const severity = configured === 'off' ? 'off' : finding.severity ?? configured
      return severity !== 'off' && severity !== 'info'
    })
    .map(({ check, message }) => ({ check, message }))
  if (leftover && severityFor(ctx.qa, 'leftover', ctx.targetLocale) !== 'off' && !isExactEcho(source.plain, output.plain)) {
    const words = leftover.index.find(source.plain, output.plain, leftover.otherTargets)
    if (words.length > 0) findings.push({ check: 'leftover', message: `source-language words: ${words.join(', ')}` })
  }
  if (signals?.consistency && severityFor(ctx.qa, 'inconsistent', ctx.targetLocale) !== 'off') {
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
    if (!ctx.authoredBlankIds?.has((ctx.entryIdentity ?? entryId)(entry))) findings.push({ check: 'empty', message: 'value is empty' })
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
    const identity = (ctx.entryIdentity ?? entryId)(entry)
    const countMessage = ctx.countMessages?.has(identity) === true
    const expected = ctx.pipeExpectation?.(identity) ?? pipePluralTarget(source.pipeForms, {
      mode: ctx.pipePlurals,
      sourceLocale: ctx.sourceLocale,
      targetLocale: ctx.targetLocale,
      ...(ctx.pluralForms ? { overrides: ctx.pluralForms } : {}),
      ...(ctx.pluralDecimals ? { decimals: ctx.pluralDecimals } : {}),
    }, countMessage)
    // A count message with equal forms is written as one form
    const collapsed = countMessage && output.pipeForms === 1
    if (output.pipeForms !== expected.forms && !collapsed) {
      const categories = expected.categories?.length ? ` (${expected.categories.join(' | ')})` : ''
      const forms = countMessage && expected.forms > 1 ? `1 or ${expected.forms}` : `${expected.forms}`
      findings.push({ check: 'pipe-plurals', message: `expected ${forms} plural form(s)${categories}, got ${output.pipeForms}` })
    }
  }

  // A wrong number of forms is a `pipe-plurals` error; the forms are compared only when the number fits
  if (ctx.output.pipePlurals && output.pipeForms >= 2 && !findings.some(finding => finding.check === 'pipe-plurals')) {
    const issues = pluralFormIssues(entry, target, ctx)
    if (issues.length > 0) findings.push({ check: 'plural-forms', message: issues.join('; ') })
  }

  const lengthValues = ctx.maxLengthValues?.((ctx.entryIdentity ?? entryId)(entry), target)
    ?? (entry.maxLength === undefined ? [] : [{ value: target, maxLength: entry.maxLength }])
  for (const { value, maxLength } of lengthValues) {
    if (value.length > maxLength) findings.push({ check: 'max-length', message: `${value.length} characters, limit is ${maxLength}` })
  }

  const id = (ctx.entryIdentity ?? entryId)(entry)
  const consistency = ctx.consistency
  const otherTargets = ctx.otherTargets
  findings.push(...textWarnings(source, output, ctx, entry.value, {
    ...(consistency && { sameSource: () => consistency.translatedElsewhere(id, source.plain) }),
    ...(otherTargets && { otherLocales: () => countUnchanged(source.plain, otherTargets(id), ctx.output, protect) }),
  }))

  if (ctx.leftover && !isExactEcho(source.plain, output.plain)) {
    const words = ctx.leftover.find(source.plain, output.plain, ctx.otherTargets?.((ctx.entryIdentity ?? entryId)(entry)))
    if (words.length > 0) findings.push({ check: 'leftover', message: `source-language words: ${words.join(', ')}`, words })
  }

  if (ctx.consistency && severityFor(ctx.qa, 'inconsistent', ctx.targetLocale) !== 'off') {
    const reference = ctx.consistency.inconsistent(id, output.plain)
    if (reference) findings.push({ check: 'inconsistent', message: inconsistentMessage(reference) })
  }

  return findings
}

interface LocaleValue {
  entry: TranslationEntry
  id: string
  source: ValueParts
  output?: ValueParts
}

function localeValues(
  entries: readonly TranslationEntry[],
  outputs: ReadonlyMap<string, string>,
  ctx: Pick<QaValueContext, 'sourceInterpolation' | 'output' | 'entryIdentity'>,
): LocaleValue[] {
  const protect = ctx.output.protectVueI18nSyntax === true
  const identity = ctx.entryIdentity ?? entryId
  return entries.filter(entry => !entry.isRaw).map(entry => {
    const id = identity(entry)
    const target = outputs.get(id)
    return { entry, id, source: parts(entry.value, ctx.sourceInterpolation, protect),
      output: target === undefined ? undefined : parts(target, ctx.output, protect) }
  })
}

/**
 * `leftover` index of one locale from every source entry and its existing output, as `checkLocale`
 * builds it; the engine passes it to the flagged review pass.
 */
export function leftoverIndexForLocale(
  entries: readonly TranslationEntry[],
  outputs: ReadonlyMap<string, string>,
  ctx: Pick<QaValueContext, 'sourceLocale' | 'targetLocale' | 'sourceInterpolation' | 'output' | 'glossary' | 'qa' | 'entryIdentity'>,
): LeftoverIndex {
  return buildLeftoverIndex(localeValues(entries, outputs, ctx), ctx)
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
  ctx: Pick<QaValueContext, 'sourceInterpolation' | 'output' | 'qa' | 'entryIdentity'>,
): ConsistencyIndex {
  return buildConsistencyIndex(localeValues(entries, outputs, ctx), ctx)
}

function buildConsistencyIndex(
  values: readonly LocaleValue[],
  ctx: Pick<QaValueContext, 'qa'>,
): ConsistencyIndex {
  return ConsistencyIndex.build(values.map(({ entry, id, source, output }) => ({
    id, source: source.plain, context: entry.context, pluralForm: entry.pluralForm, contextVariant: entry.contextVariant,
    target: output,
  })), ctx.qa.inconsistent?.minOccurrences)
}

function buildLeftoverIndex(
  values: readonly LocaleValue[],
  ctx: Pick<QaValueContext, 'sourceLocale' | 'targetLocale' | 'glossary' | 'qa'>,
): LeftoverIndex {
  return LeftoverIndex.build(values.map(({ source, output }) => ({ source: source.plain, target: output?.plain })), {
    sourceLocale: ctx.sourceLocale,
    options: {
      minLength: ctx.qa.leftover?.minLength,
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
  const values = localeValues(entries, outputs, ctx)
  const valueCtx: QaValueContext = { ...ctx }
  if (!ctx.leftover && severityFor(ctx.qa, 'leftover', ctx.targetLocale) !== 'off') {
    valueCtx.leftover = buildLeftoverIndex(values, ctx)
  }
  const consistencyNeeded = severityFor(ctx.qa, 'inconsistent', ctx.targetLocale) !== 'off' || severityFor(ctx.qa, 'unchanged', ctx.targetLocale) !== 'off'
  if (!ctx.consistency && consistencyNeeded) valueCtx.consistency = buildConsistencyIndex(values, ctx)
  for (const { entry, id, source, output } of values) {
    if (reportIds && !reportIds.has(id)) continue
    if (output === undefined) {
      missing++
      continue
    }
    checked++
    const target = output.raw
    for (const finding of checkValue(entry, target, valueCtx, { source, output })) {
      const configured = severityFor(ctx.qa, finding.check, ctx.targetLocale) ?? DEFAULT_SEVERITY[finding.check]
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

export const DEFAULT_PLURAL_FORMS_RATIO = 0.4
// Sentence end: `.`, `!`, `?` or `。` followed by whitespace or the end
const SENTENCE_END = /[.!?。](?=\s|$)/u

interface FormCategory {
  label: string
  /** The category matches exactly one integer, so the form may leave out the count */
  single: boolean
}

/** Integer counts 0 to 200, as used to select the default pipe categories. */
function localeCategories(locale: string, labels: readonly PluralForm[]): FormCategory[] {
  const rules = new Intl.PluralRules(locale)
  const counts = new Map<string, number>()
  const zeroCategory = labels.includes('zero') ? 'zero' : rules.select(0)
  counts.set(zeroCategory, 1)
  for (let value = 1; value <= 200; value++) {
    const category = rules.select(value)
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  return labels.map(label => ({ label, single: counts.get(label) === 1 }))
}

function pipeFormCategories(forms: number, locale: string, ctx: QaValueContext, labels?: readonly PluralForm[]): FormCategory[] | undefined {
  if (labels?.length === forms) return localeCategories(locale, labels)
  const cldr = pipePluralFormsFor(locale, { overrides: ctx.pluralForms, decimals: ctx.pluralDecimals })
  if (ctx.pipePlurals === 'cldr') {
    if (forms === cldr.length) return localeCategories(locale, cldr)
    if (!cldr.includes('zero') && forms === cldr.length + 1) return localeCategories(locale, ['zero', ...cldr])
  }
  const one = { label: 'one', single: true }
  const other = { label: 'other', single: false }
  if (forms === 2) return [one, other]
  if (forms === 3) return [{ label: 'zero', single: true }, one, other]
  return forms === cldr.length ? localeCategories(locale, cldr) : undefined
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
function formProblems(value: string, interpolation: InterpolationConfig, locale: string, ctx: QaValueContext, labels?: readonly PluralForm[]): FormProblems[] | undefined {
  const { tokenized, tokens } = tokenize(value, interpolation, { protectVueI18nSyntax: ctx.output.protectVueI18nSyntax === true })
  const texts = splitPipePluralForms(tokenized)
  if (texts.length < 2) return undefined
  const categories = pipeFormCategories(texts.length, locale, ctx, labels)
  if (categories === undefined) return undefined
  const forms = categories.map(({ label, single }, index) => {
    const text = texts[index]!
    const plain = unescapeXml(text.replace(TOKEN_PATTERN, ' ')).replace(MARKUP, ' ').replace(/\s+/g, ' ').trim()
    return {
      name: `form ${index + 1} (${label})`,
      label,
      single,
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
  const forms = formProblems(target, ctx.output, ctx.targetLocale, ctx, ctx.targetCategories?.((ctx.entryIdentity ?? entryId)(entry)))
  if (forms === undefined) return []
  // Sentences and length of the source as written; its placeholders with the count exemption of the source locale
  const source = formProblems(entry.value, ctx.sourceInterpolation, ctx.sourceLocale, ctx, ctx.sourceCategories?.((ctx.entryIdentity ?? entryId)(entry))) ?? []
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
