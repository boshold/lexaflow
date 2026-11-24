import { localeLanguage } from '../../core/locale-language.js'
import type { AiConfig, ReasoningLevel } from '../../types/config.js'
import type { AiBatchItem } from './batcher.js'
import type { RequestSpec } from './plan.js'
import { answerFormFactor, formCategories, type ResponseShape } from './prompt.js'
import { PROVIDER_INFO } from './provider-info.js'
import { responseSchemaJson, type ReviewOutput } from './response.js'
import { meaningConstraint } from './meaning.js'
import { countTokens } from './tokens.js'

export type TokenCounter = (text: string) => number | Promise<number>

/** Target tokens per source token (o200k, JSON-encoded) when the language has no own entry */
export const DEFAULT_LENGTH_RATIO = 1.3

/**
 * Target tokens per source token from English, by target language: de, fr, pl, ja, ru and ro measured on the smoke
 * catalog (haiku-5-5, 2026-11), the others assumed from a related language
 */
const LENGTH_RATIOS: Readonly<Record<string, number>> = {
  de: 1.25, nl: 1.25, sv: 1.2, da: 1.2, nb: 1.2, no: 1.2,
  fr: 1.2, es: 1.2, it: 1.2, pt: 1.2, ca: 1.2,
  pl: 1.5, cs: 1.5, sk: 1.5, ro: 1.5, hu: 1.5, fi: 1.5, hr: 1.5, sl: 1.5, lt: 1.5, lv: 1.5, et: 1.5, tr: 1.4,
  ru: 1.25, uk: 1.25, bg: 1.25, sr: 1.25, el: 1.4,
  ja: 1.35, ko: 1.3, zh: 1.0,
}

export function lengthRatio(locale: string): number {
  const language = localeLanguage(locale)
  return Object.hasOwn(LENGTH_RATIOS, language) ? LENGTH_RATIOS[language]! : DEFAULT_LENGTH_RATIO
}

/** Share of reviewed items the review corrects, and the tokens of a correction's reason */
export const REVIEW_CORRECTION_RATE = 0.05
const REASON_TOKENS = 20

/**
 * Reasoning tokens per item, billed as output. `low` measured on haiku-5-5 reviews (adaptive thinking, 900 to 3,000
 * tokens per 40 items over two runs, so the range must stay wide); the other levels are assumed
 */
export const REASONING_TOKENS_PER_ITEM: Readonly<Record<ReasoningLevel, number>> = {
  'none': 0,
  'minimal': 10,
  'low': 30,
  'medium': 100,
  'high': 250,
  'provider-default': 100,
}

/** Token counters scaled to the provider's tokenizer */
export interface Measures {
  input: TokenCounter
  output: TokenCounter
}

export function measuresFor(config: Pick<AiConfig, 'provider'>, count: TokenCounter = countTokens): Measures {
  const info = PROVIDER_INFO[config.provider]
  const scaled = (factor = 1): TokenCounter => async text => Math.ceil(await count(text) * factor)
  return { input: scaled(info.inputTokenFactor), output: scaled(info.outputTokenFactor) }
}

export interface PlannedTokens {
  /** Provider tokens of the instructions */
  instructionTokens: number
  /** The cacheable prefix: instructions, output schema and the fixed request overhead */
  prefixTokens: number
  /** Prefix and payload */
  inputTokens: number
  outputTokens: number
}

export async function plannedPrefix(
  instructions: string, shape: ResponseShape, kind: 'translation' | 'review', config: AiConfig, measures: Measures,
): Promise<Pick<PlannedTokens, 'instructionTokens' | 'prefixTokens'>> {
  const [instructionTokens, schemaTokens] = await Promise.all([
    measures.input(instructions), responseSchemaJson(kind, shape, config.reviewMeaning).then(measures.input),
  ])
  const overhead = PROVIDER_INFO[config.provider].requestOverheadTokens ?? 0
  return { instructionTokens, prefixTokens: instructionTokens + schemaTokens + overhead }
}

/** Planned tokens of one request; the dry estimate and the per-request maxCost admission both use this */
export async function plannedTokens(spec: RequestSpec, config: AiConfig, measures: Measures): Promise<PlannedTokens> {
  const review = spec.kind === 'review' || spec.kind === 'flagged-review'
  const [prefix, payloadTokens] = await Promise.all([
    plannedPrefix(spec.instructions, spec.shape, review ? 'review' : 'translation', config, measures),
    measures.input(spec.payload),
  ])
  const outputTokens = spec.readingCount !== undefined
    ? await measures.output(JSON.stringify({ readings: [] })) + spec.readingCount * (48 + REASONING_TOKENS_PER_ITEM[config.reviewReasoning])
    : review
    ? await reviewOutputTokens(spec.items, spec.shape.plural, config, spec.targetLocale, measures.output, spec.translations)
    : await translationOutputTokens(spec.items, spec.shape.plural, spec.targetLocale, measures.output)
      + spec.items.length * REASONING_TOKENS_PER_ITEM[config.reasoning]
  return { ...prefix, inputTokens: prefix.prefixTokens + payloadTokens, outputTokens }
}

/** The answer text as the model writes it inside the JSON string: escapes included, quotes not */
function encoded(value: string): string {
  return JSON.stringify(value).slice(1, -1)
}

async function answerTokens(item: AiBatchItem, locale: string, measure: TokenCounter): Promise<number> {
  return Math.ceil(await measure(encoded(item.value)) * lengthRatio(locale) * answerFormFactor(item))
}

/** A plain item in a plural-shaped request is answered twice, as text and as form `other` (measured: 39 of 40 items) */
function answerCopies(item: AiBatchItem, plural: boolean): number {
  return plural && formCategories(item) === undefined ? 2 : 1
}

function answerFields(item: AiBatchItem, plural: boolean) {
  const forms = plural ? formCategories(item) ?? ['other'] : undefined
  return { id: item.id, text: '', ...(forms && { forms: forms.map(category => ({ category, text: '' })) }) }
}

/** Answer items of a translation request; batches keep plural-shaped items apart, so plain items are answered once */
export async function translationOutputTokens(items: readonly AiBatchItem[], plural: boolean, locale: string, measure: TokenCounter): Promise<number> {
  const tokens = await Promise.all(items.map(async (item) => {
    const skeleton = await measure(`${JSON.stringify(answerFields(item, plural))},`)
    return skeleton + await answerTokens(item, locale, measure) * answerCopies(item, plural)
  }))
  return tokens.reduce((total, value) => total + value, 0) + await measure(JSON.stringify({ items: [] }))
}

/** Confirmed ids, corrections for REVIEW_CORRECTION_RATE of the items, and the reasoning allowance */
export async function reviewOutputTokens(
  items: readonly AiBatchItem[],
  plural: boolean,
  config: Pick<AiConfig, 'reviewReasoning' | 'reviewMeaning'>,
  locale: string,
  measure: TokenCounter,
  translations?: ReadonlyMap<string, string>,
): Promise<number> {
  const corrections = await Promise.all(items.map(async item => await measure(`${JSON.stringify({ ...answerFields(item, plural), reason: '' })},`)
    + await answerTokens(item, locale, measure) * answerCopies(item, plural) + REASON_TOKENS))
  const checks = config.reviewMeaning ? items.flatMap(item => {
    const reason = meaningConstraint(item.value, translations?.get(item.id) ?? '')
    return reason ? [{ id: item.id, reason, example: 'Does the stated action still apply at the exact boundary?', sourceTrue: false, translationTrue: false }] : []
  }) : undefined
  return await reviewResponseOverhead(items.map(item => item.id), measure, checks)
    + Math.ceil(corrections.reduce((total, value) => total + value, 0) * REVIEW_CORRECTION_RATE)
    + items.length * REASONING_TOKENS_PER_ITEM[config.reviewReasoning]
}

export function reviewResponseOverhead(ids: readonly string[], measure: TokenCounter = countTokens, checks?: ReviewOutput['checks']): Promise<number> {
  return Promise.resolve(measure(JSON.stringify({ ...(checks && { checks, unresolved: [] }), corrections: [], confirmedIds: ids })))
}

export async function sumItemTokens(
  items: readonly AiBatchItem[],
  measure: TokenCounter,
  factor: (item: AiBatchItem) => number = () => 1,
): Promise<number> {
  const tokens = await Promise.all(items.map(async item => await measure(item.value) * factor(item)))
  return tokens.reduce((total, value) => total + value, 0)
}
