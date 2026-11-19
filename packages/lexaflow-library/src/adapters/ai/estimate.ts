import type { AdapterEstimate, ReviewRequest, TranslateBatchRequest, UsageBilling } from '../../types/adapter.js'
import type { AiConfig } from '../../types/config.js'
import { buildBatches } from './batcher.js'
import { effectiveTier, PROVIDER_INFO } from './provider-info.js'
import type { AiBatch } from './batcher.js'
import { buildInstructions, buildReviewInstructions, buildReviewPayload, buildUserPayload, formCategories, hasOptionalCountForms } from './prompt.js'
import { cacheMinimumTokens, promptCacheKey } from './prompt-cache.js'
import type { InstructionOptions } from './prompt.js'
import { countTokens } from './tokens.js'
import { UsageMeter } from './usage.js'
import type { PriceLookup, UsageTokens } from './usage.js'

const TRANSLATION_OUTPUT_FACTOR = 1.3
export const REVIEW_OUTPUT_FACTOR = 0.1
export const REVIEW_THINKING_ALLOWANCE = 256
/** Assumed share of items the qa checks flag for `review: 'flagged'`; the real share is only known after translating */
export const FLAGGED_REVIEW_SHARE = 0.1

export interface EstimateOptions {
  config: AiConfig
  model: string
  reviewModel?: string
  priceLookup?: PriceLookup
  countTokens?: TokenCounter
  instructionOptions?: InstructionOptions
}

type TokenCounter = (text: string) => number | Promise<number>

function renderingFor(texts: TranslateBatchRequest['texts']) {
  return {
    pipePlurals: texts.some(text => text.pipePluralForms !== undefined || text.pluralProfile !== undefined),
    pipePluralCategories: texts.some(text => text.pipePluralCategories !== undefined || text.pluralProfile?.mode === 'cldr'),
  }
}

export function reviewResponseOverhead(ids: readonly string[], measure: TokenCounter = countTokens): Promise<number> {
  return Promise.resolve(measure(JSON.stringify({ corrections: [], confirmedIds: ids })))
}

interface TokenTotals extends UsageTokens {
  requests: number
}

/**
 * Prompt caching in the estimate: the first request of each prefix (model, output schema, instructions) writes it,
 * later ones read it. Only for a provider that needs an explicit marker, with caching on and a model whose minimum is
 * known and reached; the run is assumed to keep the 5-minute entries warm.
 */
class EstimateCache {
  private readonly seen = new Set<string>()

  constructor(private readonly model: string, private readonly overhead: number) {}

  static for(config: AiConfig, model: string): EstimateCache | undefined {
    const info = PROVIDER_INFO[config.provider]
    if (!info.explicitPromptCache || config.promptCache === false || cacheMinimumTokens(model) === undefined) return undefined
    return new EstimateCache(model, info.requestOverheadTokens ?? 0)
  }

  /** Cache fields of one request whose scaled instructions are `instructionTokens` */
  tokens(schema: string, instructions: string, instructionTokens: number): Pick<UsageTokens, 'cacheReadTokens' | 'cacheWriteTokens' | 'cacheWrite5mTokens'> {
    const prefix = instructionTokens + this.overhead
    if (prefix < (cacheMinimumTokens(this.model) ?? Infinity)) return {}
    const key = promptCacheKey(this.model, schema, instructions)
    if (this.seen.has(key)) return { cacheReadTokens: prefix, cacheWriteTokens: 0 }
    this.seen.add(key)
    return { cacheReadTokens: 0, cacheWriteTokens: prefix, cacheWrite5mTokens: prefix }
  }
}

function isPluralBatch(batch: AiBatch): boolean {
  return batch.items.some(item => formCategories(item) !== undefined)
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
  const factor = info.tokenFactor ?? 1
  const measure: TokenCounter = async text => Math.ceil(await count(text) * factor)
  const overhead = info.requestOverheadTokens ?? 0
  const translations = withOverhead(await estimateTranslations(batches, request, options.config, measure, options.instructionOptions,
    EstimateCache.for(options.config, options.model)), overhead)
  const review = request.skipReview ? false : options.config.review
  const reviewBatches = review === 'flagged'
    ? await buildBatches(flaggedSample(request.texts), {
        batchSize: options.config.batchSize,
        maxTokens: Number.MAX_SAFE_INTEGER,
        countTokens: count,
      })
    : review ? batches : []
  const reviews = withOverhead(await estimateReviews(reviewBatches, request, options.config, measure, options.instructionOptions,
    EstimateCache.for(options.config, options.reviewModel ?? options.model)), overhead)
  const billing: UsageBilling = info.kind === 'subscription' ? 'subscription' : effectiveTier(options.config)
  const provider = {
    name: options.config.provider,
    pricingProviderId: info.pricingProviderId,
  }
  const translationMeter = new UsageMeter(
    provider,
    options.model,
    billing,
    options.priceLookup,
  )
  const reviewMeter = new UsageMeter(
    provider,
    options.reviewModel ?? options.model,
    billing,
    options.priceLookup,
  )
  // Each request is priced on its own, like the usage meter after the run (long-context tiers apply per request)
  const listPrice = addPrices(priceEach(translations, translationMeter), priceEach(reviews, reviewMeter))
  const total = sumTotals([...translations, ...reviews])

  return {
    requests: total.requests,
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    ...(total.cacheReadTokens === undefined ? {} : { cacheReadTokens: total.cacheReadTokens }),
    costUsd: billing === 'subscription' ? 0 : listPrice === null ? null : billing === 'free' ? 0 : listPrice,
    paidEquivalentUsd: listPrice,
    model: `${options.config.provider}/${options.model}`,
    billing,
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
  const factor = info.tokenFactor ?? 1
  const measure: TokenCounter = async text => Math.ceil(await count(text) * factor)
  const requests: TokenTotals[] = []
  const cache = EstimateCache.for(options.config, options.model)
  for (const batch of batches) {
    const instructions = buildReviewInstructions(options.config, request.targetLocale, true,
      options.instructionOptions?.pipePluralCategories ?? renderingFor(request.texts).pipePluralCategories, hasOptionalCountForms(batch.items))
    const instructionTokens = await measure(instructions)
    const firstId = (id: string): string => batch.idMap.get(id)?.[0] ?? id
    const payload = buildReviewPayload(batch, {
      sourceLocale: request.sourceLocale,
      targetLocale: request.targetLocale,
      targetPluralForms: request.targetPluralForms,
      config: options.config,
    }, new Map(batch.items.map(item => [item.id, translationById.get(firstId(item.id)) ?? ''])),
    new Map(batch.items.map(item => [item.id, flagsById.get(firstId(item.id)) ?? []])))
    const itemTokens = await sumItemTokens(batch, measure)
    requests.push({
      requests: 1,
      ...cache?.tokens(isPluralBatch(batch) ? 'review-plural' : 'review', instructions, instructionTokens),
      inputTokens: instructionTokens + await measure(payload) + (info.requestOverheadTokens ?? 0),
      outputTokens: Math.ceil(itemTokens * REVIEW_OUTPUT_FACTOR)
        + await reviewResponseOverhead(batch.items.map(item => item.id), measure)
        + (options.config.reviewReasoning === 'none' ? 0 : REVIEW_THINKING_ALLOWANCE),
    })
  }
  const billing: UsageBilling = info.kind === 'subscription' ? 'subscription' : effectiveTier(options.config)
  const meter = new UsageMeter({ name: options.config.provider, pricingProviderId: info.pricingProviderId }, options.model, billing, options.priceLookup)
  const listPrice = priceEach(requests, meter)
  const total = sumTotals(requests)
  return {
    requests: total.requests,
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    ...(total.cacheReadTokens === undefined ? {} : { cacheReadTokens: total.cacheReadTokens }),
    costUsd: billing === 'subscription' ? 0 : listPrice === null ? null : billing === 'free' ? 0 : listPrice,
    paidEquivalentUsd: listPrice,
    model: `${options.config.provider}/${options.model}`,
    billing,
  }
}

async function estimateTranslations(
  batches: AiBatch[],
  request: TranslateBatchRequest,
  config: AiConfig,
  measure: TokenCounter,
  instructionOptions?: InstructionOptions,
  cache?: EstimateCache,
): Promise<TokenTotals[]> {
  const requests: TokenTotals[] = []
  const responseWrapperTokens = await measure(JSON.stringify({ items: [] }))
  for (const batch of batches) {
    const instructions = buildInstructions(config, { ...(instructionOptions ?? renderingFor(request.texts)), targetLocale: request.targetLocale, countOmission: hasOptionalCountForms(batch.items) })
    const instructionTokens = await measure(instructions)
    const payload = buildUserPayload(batch, {
      sourceLocale: request.sourceLocale,
      targetLocale: request.targetLocale,
      targetPluralForms: request.targetPluralForms,
      config,
    })
    const itemTokens = await sumItemTokens(batch, measure)
    const itemOverhead = await sumResponseItemOverhead(batch, measure)
    requests.push({
      requests: 1,
      ...cache?.tokens(isPluralBatch(batch) ? 'translation-plural' : 'translation', instructions, instructionTokens),
      inputTokens: instructionTokens + await measure(payload),
      outputTokens: Math.ceil(itemTokens * TRANSLATION_OUTPUT_FACTOR) + itemOverhead + responseWrapperTokens,
    })
  }
  return requests
}

/** FLAGGED_REVIEW_SHARE of the texts (rounded up), spread evenly */
function flaggedSample<T>(texts: readonly T[]): T[] {
  const count = Math.ceil(Number((texts.length * FLAGGED_REVIEW_SHARE).toFixed(6)))
  return Array.from({ length: count }, (_, index) => texts[Math.floor(index * texts.length / count)]!)
}

async function estimateReviews(
  batches: AiBatch[],
  request: TranslateBatchRequest,
  config: AiConfig,
  measure: TokenCounter,
  instructionOptions?: InstructionOptions,
  cache?: EstimateCache,
): Promise<TokenTotals[]> {
  const requests: TokenTotals[] = []
  for (const batch of batches) {
    const instructions = buildReviewInstructions(config, request.targetLocale, config.review === 'flagged',
      instructionOptions?.pipePluralCategories ?? renderingFor(request.texts).pipePluralCategories, hasOptionalCountForms(batch.items))
    const instructionTokens = await measure(instructions)
    const translations = new Map(batch.items.map(item => [item.id, item.value]))
    const payload = buildReviewPayload(batch, {
      sourceLocale: request.sourceLocale,
      targetLocale: request.targetLocale,
      targetPluralForms: request.targetPluralForms,
      config,
    }, translations)
    const itemTokens = await sumItemTokens(batch, measure)
    const translationGrowth = Math.ceil(itemTokens * (TRANSLATION_OUTPUT_FACTOR - 1))
    requests.push({
      requests: 1,
      ...cache?.tokens(isPluralBatch(batch) ? 'review-plural' : 'review', instructions, instructionTokens),
      inputTokens: instructionTokens + await measure(payload) + translationGrowth,
      outputTokens: Math.ceil(itemTokens * REVIEW_OUTPUT_FACTOR)
        + await reviewResponseOverhead(batch.items.map(item => item.id), measure)
        + (config.reviewReasoning === 'none' ? 0 : REVIEW_THINKING_ALLOWANCE),
    })
  }
  return requests
}

/** JSON the model writes around each translated value: `{"id":"…","text":""},` */
async function sumResponseItemOverhead(batch: AiBatch, measure: TokenCounter): Promise<number> {
  const tokens = await Promise.all(batch.items.map(item => measure(`${JSON.stringify({ id: item.id, text: '' })},`)))
  return tokens.reduce((total, value) => total + value, 0)
}

async function sumItemTokens(
  batch: AiBatch,
  measure: TokenCounter,
): Promise<number> {
  const tokens = await Promise.all(batch.items.map(item => measure(item.value)))
  return tokens.reduce((total, value) => total + value, 0)
}

function withOverhead(requests: TokenTotals[], overhead: number): TokenTotals[] {
  return requests.map(totals => ({ ...totals, inputTokens: totals.inputTokens + overhead }))
}

function sumTotals(requests: TokenTotals[]): TokenTotals {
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
  let total = 0
  for (const tokens of requests) {
    const price = meter.priceOf(tokens)
    if (price === null) return null
    total += price
  }
  return total
}

function addPrices(first: number | null, second: number | null): number | null {
  return first === null || second === null ? null : first + second
}
