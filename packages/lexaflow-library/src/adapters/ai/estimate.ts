import type { AdapterEstimate, TranslateBatchRequest } from '../../types/adapter.js'
import type { AiConfig } from '../../types/config.js'
import { buildBatches } from './batcher.js'
import type { AiBatch } from './batcher.js'
import { buildInstructions, buildReviewInstructions, buildReviewPayload, buildUserPayload } from './prompt.js'
import { countTokens } from './tokens.js'
import { UsageMeter } from './usage.js'
import type { PriceLookup, UsageTokens } from './usage.js'

const TRANSLATION_OUTPUT_FACTOR = 1.3
export const REVIEW_OUTPUT_FACTOR = 0.1
export const REVIEW_THINKING_ALLOWANCE = 256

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
  const measure = options.countTokens ?? countTokens
  const batches = await buildBatches(request.texts, {
    batchSize: options.config.batchSize,
    maxTokens: Number.MAX_SAFE_INTEGER,
    countTokens: measure,
  })
  const translation = await estimateTranslations(batches, request, options.config, measure)
  const review = options.config.review
    ? await estimateReviews(batches, request, options.config, measure)
    : emptyTotals()
  const translationMeter = new UsageMeter(
    options.config.provider,
    options.model,
    options.config.tier,
    options.priceLookup,
  )
  const reviewMeter = new UsageMeter(
    options.config.provider,
    options.reviewModel ?? options.model,
    options.config.tier,
    options.priceLookup,
  )
  const translationPrice = translationMeter.priceOf(translation)
  const reviewPrice = review.requests === 0 ? 0 : reviewMeter.priceOf(review)
  const listPrice = addPrices(translationPrice, reviewPrice)

  return {
    requests: translation.requests + review.requests,
    inputTokens: translation.inputTokens + review.inputTokens,
    outputTokens: translation.outputTokens + review.outputTokens,
    costUsd: listPrice === null ? null : options.config.tier === 'free' ? 0 : listPrice,
    paidEquivalentUsd: listPrice,
    model: `${options.config.provider}/${options.model}`,
  }
}

async function estimateTranslations(
  batches: AiBatch[],
  request: TranslateBatchRequest,
  config: AiConfig,
  measure: TokenCounter,
): Promise<TokenTotals> {
  const totals = emptyTotals()
  const instructions = buildInstructions(config)
  const instructionTokens = await measure(instructions)
  for (const batch of batches) {
    const payload = buildUserPayload(batch, {
      sourceLocale: request.sourceLocale,
      targetLocale: request.targetLocale,
      targetPluralForms: request.targetPluralForms,
      config,
    })
    const itemTokens = await sumItemTokens(batch, measure)
    totals.requests++
    totals.inputTokens += instructionTokens + await measure(payload)
    totals.outputTokens += Math.ceil(itemTokens * TRANSLATION_OUTPUT_FACTOR)
  }
  return totals
}

async function estimateReviews(
  batches: AiBatch[],
  request: TranslateBatchRequest,
  config: AiConfig,
  measure: TokenCounter,
): Promise<TokenTotals> {
  const totals = emptyTotals()
  const instructionTokens = await measure(buildReviewInstructions(config))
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
    totals.requests++
    totals.inputTokens += instructionTokens + await measure(payload) + translationGrowth
    totals.outputTokens += Math.ceil(itemTokens * REVIEW_OUTPUT_FACTOR)
      + (config.reviewReasoning === 'none' ? 0 : REVIEW_THINKING_ALLOWANCE)
  }
  return totals
}

async function sumItemTokens(
  batch: AiBatch,
  measure: TokenCounter,
): Promise<number> {
  const tokens = await Promise.all(batch.items.map(item => measure(item.value)))
  return tokens.reduce((total, value) => total + value, 0)
}

function emptyTotals(): TokenTotals {
  return { requests: 0, inputTokens: 0, outputTokens: 0 }
}

function addPrices(first: number | null, second: number | null): number | null {
  return first === null || second === null ? null : first + second
}
