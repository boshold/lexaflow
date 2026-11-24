import type { AdapterEstimate, EstimateRange, ReviewRequest, TranslateBatchRequest, UsageBilling, UsageRequestKind } from '../../types/adapter.js'
import { rangeFactors } from './calibration.js'
import type { CalibrationView, Correction } from './calibration.js'
import type { AiConfig } from '../../types/config.js'
import { buildBatches } from './batcher.js'
import { effectiveTier, PROVIDER_INFO } from './provider-info.js'
import type { AiBatch, AiBatchItem } from './batcher.js'
import { cacheMinimumTokens, promptCacheKey } from './prompt-cache.js'
import { responseShape, type InstructionOptions } from './prompt.js'
import { countTokens } from './tokens.js'
import { lengthRatio, measuresFor, plannedPrefix, plannedTokens, sumItemTokens } from './cost-model.js'
import type { Measures, TokenCounter } from './cost-model.js'
import { readingPlan } from './meaning-reading.js'
import type { RequestSpec } from './plan.js'
import { RequestPlanner } from './plan.js'
export { reviewResponseOverhead } from './cost-model.js'
import { BATCH_PRICE_FACTOR, UsageMeter } from './usage.js'
import type { PriceLookup, UsageTokens } from './usage.js'

/** Default share of items the qa checks flag for `review: 'flagged'` (`ai.reviewFlaggedShare`); the real share is only known after translating */
export const FLAGGED_REVIEW_SHARE = 0.02
/** Share of items whose first answer fails verification and is retried (measured: about 1 %) */
export const RETRY_SHARE = 0.01
/** Items per collected retry request */
export const RETRY_BATCH_SIZE = 10
/** Share of retried items that fail the collected retry too and go again one by one */
export const RETRY_SECOND_ROUND_SHARE = 0.3
/** Retry hint per item: the problem the checks found */
const RETRY_PROBLEM_TOKENS = 30

export interface EstimateOptions {
  config: AiConfig
  model: string
  reviewModel?: string
  priceLookup?: PriceLookup
  countTokens?: TokenCounter
  instructionOptions?: InstructionOptions
  /** Corrections from earlier runs (`.lexaflow-calibration.json`) */
  calibration?: CalibrationView
}

/** Applies the calibration of each request's kind to its planned tokens */
class Calibrator {
  constructor(private readonly options: EstimateOptions, private readonly locale: string) {}

  apply(tokens: { inputTokens: number; outputTokens: number }, kind: UsageRequestKind, model: string): Pick<PlannedRequest, 'inputTokens' | 'outputTokens' | 'range'> {
    const correction = this.options.calibration?.correction({ provider: this.options.config.provider, model, locale: this.locale, kind })
    return {
      inputTokens: Math.ceil(tokens.inputTokens * (correction?.input ?? 1)),
      outputTokens: Math.ceil(tokens.outputTokens * (correction?.output ?? 1)),
      range: { ...rangeFactors(correction), ...(correction && { correction }) },
    }
  }
}

function renderingFor(texts: TranslateBatchRequest['texts']): InstructionOptions {
  return {
    pipePlurals: texts.some(text => text.pipePluralForms !== undefined || text.pluralProfile !== undefined),
    pipePluralCategories: texts.some(text => text.pipePluralCategories !== undefined || text.pluralProfile?.mode === 'cldr'),
  }
}

interface TokenTotals extends UsageTokens {
  requests: number
  /** Sent as a Message Batch: priced at batch prices */
  batch?: boolean
  /** Price factors of the range around this request, and the calibration behind them */
  range?: { low: number; high: number; correction?: Correction }
}

interface PlannedRequest extends TokenTotals {
  /** Cached prefix (model, output schema, instructions); `followUp`: a retry that does not count as a planned use */
  prefix?: { key: string; tokens: number; followUp?: boolean }
}

/** The planner the adapter sends with; without instruction options (custom callers) they follow the request texts */
function plannerFor(options: EstimateOptions, texts: TranslateBatchRequest['texts']): RequestPlanner {
  return new RequestPlanner(options.config, options.instructionOptions ?? renderingFor(texts), {
    translation: options.model, review: options.reviewModel ?? options.model,
  })
}

/**
 * Prompt caching in the estimate, like the adapter: a prefix that more than one planned request of the run uses is
 * written by the first and read by the others (retries read it too); a prefix of a single planned request gets no
 * marker. Only for a provider that needs an explicit marker, with caching on and a model whose minimum is known and
 * reached; the run is assumed to keep the 5-minute entries warm.
 */
function applyPromptCache(requests: PlannedRequest[], config: AiConfig, model: string): TokenTotals[] {
  const info = PROVIDER_INFO[config.provider]
  const minimum = cacheMinimumTokens(model)
  const strip = ({ prefix: _prefix, ...totals }: PlannedRequest): TokenTotals => totals
  if (!info.explicitPromptCache || config.promptCache === false || minimum === undefined) return requests.map(strip)
  const uses = new Map<string, number>()
  for (const { prefix } of requests) {
    if (prefix && !prefix.followUp) uses.set(prefix.key, (uses.get(prefix.key) ?? 0) + 1)
  }
  const written = new Set<string>()
  return requests.map((request) => {
    const { prefix } = request
    if (!prefix || prefix.tokens < minimum || (uses.get(prefix.key) ?? 0) < 2) return strip(request)
    if (written.has(prefix.key)) return { ...strip(request), cacheReadTokens: prefix.tokens, cacheWriteTokens: 0 }
    written.add(prefix.key)
    return { ...strip(request), cacheReadTokens: 0, cacheWriteTokens: prefix.tokens, cacheWrite5mTokens: prefix.tokens }
  })
}

function prefixOf(model: string, schema: string, instructions: string, tokens: number): NonNullable<PlannedRequest['prefix']> {
  return { key: promptCacheKey(model, schema, instructions), tokens }
}

export async function estimateAiRequest(
  request: TranslateBatchRequest,
  options: EstimateOptions,
): Promise<AdapterEstimate> {
  const count = options.countTokens ?? countTokens
  const batches = await buildBatches(request.texts, {
    batchSize: options.config.batchSize,
    maxTokens: Number.MAX_SAFE_INTEGER,
    countTokens: count,
  })
  const info = PROVIDER_INFO[options.config.provider]
  const measures = measuresFor(options.config, count)
  const planner = plannerFor(options, request.texts)
  const reviewModel = options.reviewModel ?? options.model
  // Batch: the first pass goes as a Message Batch without cache marker; retries and reviews stay synchronous
  const batched = request.batch === true && options.config.provider === 'anthropic'
  const calibrator = new Calibrator(options, request.targetLocale)
  const translations = applyPromptCache(await estimateTranslations(batches, request, planner, measures, calibrator, batched), options.config, options.model)
  const review = request.skipReview ? false : options.config.review
  const reviewBatches = review === 'flagged'
    ? await buildBatches(flaggedSample(request.texts, options.config.reviewFlaggedShare ?? FLAGGED_REVIEW_SHARE), {
        batchSize: options.config.batchSize,
        maxTokens: Number.MAX_SAFE_INTEGER,
        countTokens: count,
      })
    : review ? batches : []
  const reviews = applyPromptCache(await estimateReviews(reviewBatches, request, planner, measures, calibrator, review === 'flagged'), options.config, reviewModel)
  const billing: UsageBilling = info.kind === 'subscription' ? 'subscription' : effectiveTier(options.config)
  const provider = {
    name: options.config.provider,
    pricingProviderId: info.pricingProviderId,
  }
  const translationMeter = new UsageMeter(provider, options.model, billing, options.priceLookup)
  const reviewMeter = new UsageMeter(provider, reviewModel, billing, options.priceLookup)
  // Each request is priced on its own, like the usage meter after the run (long-context tiers apply per request)
  const prices = addRanges(priceRange(translations, translationMeter), priceRange(reviews, reviewMeter))
  const listPrice = prices?.mid ?? null
  const total = sumTotals([...translations, ...reviews])
  const batchRequests = translations.filter(item => item.batch)
  const costUsd = billedCost(billing, listPrice)

  return {
    requests: total.requests,
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    ...(total.cacheReadTokens === undefined ? {} : { cacheReadTokens: total.cacheReadTokens }),
    costUsd,
    paidEquivalentUsd: listPrice,
    model: `${options.config.provider}/${options.model}`,
    billing,
    ...(batched ? { batch: { requests: batchRequests.length, paidEquivalentUsd: priceEach(batchRequests, translationMeter) } } : {}),
    range: estimateRange(prices, [...translations, ...reviews]),
  }
}

/** Estimate of `lexaflow review`: review requests only, with the existing translations and flags in the payload */
export async function estimateAiReview(
  request: ReviewRequest,
  options: Omit<EstimateOptions, 'reviewModel'>,
): Promise<AdapterEstimate> {
  const count = options.countTokens ?? countTokens
  const translationById = new Map(request.texts.map(text => [text.id, text.translation]))
  const flagsById = new Map(request.texts.map(text => [text.id, text.flags]))
  const batches = await buildBatches(request.texts, {
    batchSize: options.config.batchSize,
    maxTokens: Number.MAX_SAFE_INTEGER,
    countTokens: count,
    groupKey: text => translationById.get(text.id) ?? '',
  })
  const info = PROVIDER_INFO[options.config.provider]
  const measures = measuresFor(options.config, count)
  const planner = plannerFor(options, request.texts)
  const calibrator = new Calibrator(options, request.targetLocale)
  const planned: PlannedRequest[] = []
  for (const batch of batches) {
    const firstId = (id: string): string => batch.idMap.get(id)?.[0] ?? id
    const spec = planner.review(batch, request, new Map(batch.items.map(item => [item.id, translationById.get(firstId(item.id)) ?? ''])), true,
      new Map(batch.items.map(item => [item.id, flagsById.get(firstId(item.id)) ?? []])))
    planned.push(...await priceReviewPlan(spec, request.sourceLocale, options.config, measures, calibrator))
  }
  const requests = applyPromptCache(planned, options.config, options.model)
  const billing: UsageBilling = info.kind === 'subscription' ? 'subscription' : effectiveTier(options.config)
  const meter = new UsageMeter({ name: options.config.provider, pricingProviderId: info.pricingProviderId }, options.model, billing, options.priceLookup)
  const prices = priceRange(requests, meter)
  const listPrice = prices?.mid ?? null
  const total = sumTotals(requests)
  const costUsd = billedCost(billing, listPrice)
  return {
    requests: total.requests,
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    ...(total.cacheReadTokens === undefined ? {} : { cacheReadTokens: total.cacheReadTokens }),
    costUsd,
    paidEquivalentUsd: listPrice,
    model: `${options.config.provider}/${options.model}`,
    billing,
    range: estimateRange(prices, requests),
  }
}

async function estimateTranslations(
  batches: AiBatch[],
  request: TranslateBatchRequest,
  planner: RequestPlanner,
  measures: Measures,
  calibrator: Calibrator,
  batched = false,
): Promise<PlannedRequest[]> {
  const requests: PlannedRequest[] = []
  const config = planner.config
  const model = planner.models.translation
  const instructions = planner.instructionsFor(request.targetLocale).translation
  const responseWrapperTokens = await measures.output(JSON.stringify({ items: [] }))
  const prefixes = new Map<string, number>()
  let items = 0
  let itemInput = 0
  let itemOutput = 0
  for (const batch of batches) {
    const spec = planner.translation(batch, request)
    const tokens = await plannedTokens(spec, config, measures)
    prefixes.set(spec.shape.name, tokens.prefixTokens)
    items += batch.items.length
    itemInput += tokens.inputTokens - tokens.prefixTokens
    itemOutput += tokens.outputTokens - responseWrapperTokens
    requests.push({
      requests: 1,
      ...(batched ? { batch: true } : { prefix: prefixOf(model, spec.shape.name, spec.instructions, tokens.prefixTokens) }),
      ...calibrator.apply(tokens, spec.kind, model),
    })
  }
  if (items === 0) return requests
  // Retries: items whose answer failed verification, collected into requests of RETRY_BATCH_SIZE with the earlier attempt
  const retried = Math.floor(items * RETRY_SHARE)
  if (retried === 0) return requests
  const sample = sampleEvenly(batches.flatMap(batch => batch.items), retried)
  const addRetry = async (itemsToRetry: AiBatchItem[]) => {
    const shape = responseShape('translation', itemsToRetry, request.targetLocale)
    let prefixTokens = prefixes.get(shape.name)
    if (prefixTokens === undefined) {
      // Collected retries can combine plural categories from several first-pass batches.
      prefixTokens = (await plannedPrefix(instructions, shape, 'translation', config, measures)).prefixTokens
      prefixes.set(shape.name, prefixTokens)
    }
    const size = itemsToRetry.length
    const output = Math.ceil(itemOutput / items * size)
    requests.push({
      requests: 1,
      prefix: { ...prefixOf(model, shape.name, instructions, prefixTokens), followUp: true },
      ...calibrator.apply({
        inputTokens: prefixTokens + Math.ceil(itemInput / items * size) + output + RETRY_PROBLEM_TOKENS * size,
        outputTokens: output + responseWrapperTokens,
      }, 'retry', model),
    })
  }
  for (let start = 0; start < retried; start += RETRY_BATCH_SIZE) await addRetry(sample.slice(start, start + RETRY_BATCH_SIZE))
  const secondRound = sampleEvenly(sample, Math.floor(retried * RETRY_SECOND_ROUND_SHARE))
  for (const item of secondRound) await addRetry([item])
  return requests
}

/** `share` of the texts (rounded up), spread evenly */
function flaggedSample<T>(texts: readonly T[], share: number): T[] {
  const count = Math.ceil(Number((texts.length * share).toFixed(6)))
  return sampleEvenly(texts, count)
}

function sampleEvenly<T>(texts: readonly T[], count: number): T[] {
  return Array.from({ length: count }, (_, index) => texts[Math.floor(index * texts.length / count)]!)
}

async function estimateReviews(
  batches: AiBatch[],
  request: TranslateBatchRequest,
  planner: RequestPlanner,
  measures: Measures,
  calibrator: Calibrator,
  flagged: boolean,
): Promise<PlannedRequest[]> {
  const requests: PlannedRequest[] = []
  for (const batch of batches) {
    // The translations are not known yet: the source stands in for them, grown by the expected answer length
    const spec = planner.review(batch, request, new Map(batch.items.map(item => [item.id, item.value])), flagged)
    const translationGrowth = Math.ceil(await sumItemTokens(batch.items, measures.input) * (lengthRatio(request.targetLocale) - 1))
    requests.push(...await priceReviewPlan(spec, request.sourceLocale, planner.config, measures, calibrator, translationGrowth))
  }
  return requests
}

async function priceReviewPlan(spec: RequestSpec, sourceLocale: string, config: AiConfig, measures: Measures, calibrator: Calibrator, translationGrowth = 0): Promise<PlannedRequest[]> {
  const readings = config.reviewMeaning && readingPlan(spec.items.map(item => ({ item, translation: spec.translations?.get(item.id) ?? item.value })),
    sourceLocale, spec.targetLocale, spec.model, spec.kind === 'flagged-review')
  return Promise.all((readings ? [spec, readings.spec] : [spec]).map(async part => {
    const tokens = await plannedTokens(part, config, measures)
    return { requests: 1, prefix: prefixOf(part.model, part.shape.name, part.instructions, tokens.prefixTokens),
      ...calibrator.apply({ inputTokens: tokens.inputTokens + translationGrowth, outputTokens: tokens.outputTokens }, part.kind, part.model) }
  }))
}

function sumTotals(requests: TokenTotals[]): Omit<TokenTotals, 'batch'> {
  const cached = requests.some(item => item.cacheReadTokens !== undefined)
  return requests.reduce(
    (total, item) => ({
      requests: total.requests + item.requests,
      inputTokens: total.inputTokens + item.inputTokens,
      outputTokens: total.outputTokens + item.outputTokens,
      ...(cached && { cacheReadTokens: (total.cacheReadTokens ?? 0) + (item.cacheReadTokens ?? 0) }),
    }),
    { requests: 0, inputTokens: 0, outputTokens: 0, ...(cached && { cacheReadTokens: 0 }) },
  )
}

function priceEach(requests: TokenTotals[], meter: UsageMeter): number | null {
  return priceRange(requests, meter)?.mid ?? null
}

interface PriceRange { low: number; mid: number; high: number }

/** List price of each request on its own, with its range factors; null when a price is unknown */
function priceRange(requests: TokenTotals[], meter: UsageMeter): PriceRange | null {
  const total: PriceRange = { low: 0, mid: 0, high: 0 }
  for (const { batch, range, ...tokens } of requests) {
    const listed = meter.priceOf(tokens)
    if (listed === null) return null
    const price = batch ? listed * BATCH_PRICE_FACTOR : listed
    total.low += price * (range?.low ?? 1)
    total.mid += price
    total.high += price * (range?.high ?? 1)
  }
  return total
}

/** Free and subscription runs bill nothing */
function billedCost(billing: UsageBilling, listPrice: number | null): number | null {
  return billing === 'paid' ? listPrice : listPrice === null && billing !== 'subscription' ? null : 0
}

function addRanges(first: PriceRange | null, second: PriceRange | null): PriceRange | null {
  return first === null || second === null ? null : { low: first.low + second.low, mid: first.mid + second.mid, high: first.high + second.high }
}

function estimateRange(prices: PriceRange | null, requests: readonly TokenTotals[]): EstimateRange {
  const corrections = requests.map(request => request.range?.correction)
  const calibrated = corrections.length > 0 && corrections.every(correction => correction !== undefined)
  return {
    low: prices?.low ?? null,
    mid: prices?.mid ?? null,
    high: prices?.high ?? null,
    calibrated,
    ...(calibrated && { calibrationItems: Math.min(...corrections.map(correction => correction?.items ?? 0)) }),
  }
}
