import type { AdapterEstimate, TranslateBatchRequest, UsageBilling } from '../../types/adapter.js'
import type { AiConfig } from '../../types/config.js'
import { buildBatches } from './batcher.js'
import { effectiveTier, PROVIDER_INFO } from './provider-info.js'
import type { AiBatch } from './batcher.js'
import { buildInstructions, buildReviewInstructions, buildReviewPayload, buildUserPayload } from './prompt.js'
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
}

type TokenCounter = (text: string) => number | Promise<number>

interface TokenTotals extends UsageTokens {
  requests: number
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
  const translations = withOverhead(await estimateTranslations(batches, request, options.config, measure), overhead)
  const reviewBatches = options.config.review === 'flagged'
    ? await buildBatches(flaggedSample(request.texts), {
        batchSize: options.config.batchSize,
        maxTokens: Number.MAX_SAFE_INTEGER,
        countTokens: count,
      })
    : options.config.review ? batches : []
  const reviews = withOverhead(await estimateReviews(reviewBatches, request, options.config, measure), overhead)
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
): Promise<TokenTotals[]> {
  const requests: TokenTotals[] = []
  const instructionTokens = await measure(buildInstructions(config, { targetLocale: request.targetLocale }))
  const responseWrapperTokens = await measure(JSON.stringify({ items: [] }))
  for (const batch of batches) {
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
): Promise<TokenTotals[]> {
  const requests: TokenTotals[] = []
  const instructionTokens = await measure(buildReviewInstructions(config, request.targetLocale))
  for (const batch of batches) {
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
      inputTokens: instructionTokens + await measure(payload) + translationGrowth,
      outputTokens: Math.ceil(itemTokens * REVIEW_OUTPUT_FACTOR)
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
  return requests.reduce(
    (total, item) => ({
      requests: total.requests + item.requests,
      inputTokens: total.inputTokens + item.inputTokens,
      outputTokens: total.outputTokens + item.outputTokens,
    }),
    { requests: 0, inputTokens: 0, outputTokens: 0 },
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
