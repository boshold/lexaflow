import type { AdapterEstimate, ReviewRequest, TranslateBatchRequest, UsageBilling } from '../../types/adapter.js'
import type { AiConfig } from '../../types/config.js'
import { buildBatches } from './batcher.js'
import { effectiveTier, PROVIDER_INFO } from './provider-info.js'
import type { AiBatch } from './batcher.js'
import { answerFormFactor, buildInstructions, responseShape, buildReviewInstructions, buildReviewPayload, buildUserPayload, formCategories } from './prompt.js'
import { cacheMinimumTokens, promptCacheKey } from './prompt-cache.js'
import type { InstructionOptions } from './prompt.js'
import { countTokens } from './tokens.js'
import { BATCH_PRICE_FACTOR, UsageMeter } from './usage.js'
import type { PriceLookup, UsageTokens } from './usage.js'

const TRANSLATION_OUTPUT_FACTOR = 1.3
export const REVIEW_OUTPUT_FACTOR = 0.1
export const REVIEW_THINKING_ALLOWANCE = 256
/** Default share of items the qa checks flag for `review: 'flagged'` (`ai.reviewFlaggedShare`); the real share is only known after translating */
export const FLAGGED_REVIEW_SHARE = 0.02
/** Share of items whose first answer fails verification and is retried (measured: about 1 %) */
export const RETRY_SHARE = 0.01
/** Items per collected retry request */
export const RETRY_BATCH_SIZE = 10
/** Retry hint per item: the problem the checks found */
const RETRY_PROBLEM_TOKENS = 30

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
  /** Sent as a Message Batch: priced at batch prices */
  batch?: boolean
}

interface PlannedRequest extends TokenTotals {
  /** Cached prefix (model, output schema, instructions); `followUp`: a retry that does not count as a planned use */
  prefix?: { key: string; tokens: number; followUp?: boolean }
}

interface Measures {
  input: TokenCounter
  output: TokenCounter
}

function measuresFor(config: AiConfig, count: TokenCounter): Measures {
  const info = PROVIDER_INFO[config.provider]
  const scaled = (factor = 1): TokenCounter => async text => Math.ceil(await count(text) * factor)
  return { input: scaled(info.inputTokenFactor), output: scaled(info.outputTokenFactor) }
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

function prefixOf(model: string, schema: string, instructions: string, instructionTokens: number, overhead: number): NonNullable<PlannedRequest['prefix']> {
  return { key: promptCacheKey(model, schema, instructions), tokens: instructionTokens + overhead }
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
  const measures = measuresFor(options.config, count)
  const overhead = info.requestOverheadTokens ?? 0
  const reviewModel = options.reviewModel ?? options.model
  // Batch: the first pass goes as a Message Batch without cache marker; retries and reviews stay synchronous
  const batched = request.batch === true && options.config.provider === 'anthropic'
  const translations = applyPromptCache(withOverhead(await estimateTranslations(batches, request, options.config, options.model,
    measures, overhead, options.instructionOptions, batched), overhead), options.config, options.model)
  const review = request.skipReview ? false : options.config.review
  const reviewBatches = review === 'flagged'
    ? await buildBatches(flaggedSample(request.texts, options.config.reviewFlaggedShare ?? FLAGGED_REVIEW_SHARE), {
        batchSize: options.config.batchSize,
        maxTokens: Number.MAX_SAFE_INTEGER,
        countTokens: count,
      })
    : review ? batches : []
  const reviews = applyPromptCache(withOverhead(await estimateReviews(reviewBatches, request, options.config, reviewModel,
    measures, overhead, options.instructionOptions), overhead), options.config, reviewModel)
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
    reviewModel,
    billing,
    options.priceLookup,
  )
  // Each request is priced on its own, like the usage meter after the run (long-context tiers apply per request)
  const listPrice = addPrices(priceEach(translations, translationMeter), priceEach(reviews, reviewMeter))
  const total = sumTotals([...translations, ...reviews])
  const batchRequests = translations.filter(item => item.batch)

  return {
    requests: total.requests,
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    ...(total.cacheReadTokens === undefined ? {} : { cacheReadTokens: total.cacheReadTokens }),
    costUsd: billing === 'subscription' ? 0 : listPrice === null ? null : billing === 'free' ? 0 : listPrice,
    paidEquivalentUsd: listPrice,
    model: `${options.config.provider}/${options.model}`,
    billing,
    ...(batched ? { batch: { requests: batchRequests.length, paidEquivalentUsd: priceEach(batchRequests, translationMeter) } } : {}),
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
  const overhead = info.requestOverheadTokens ?? 0
  const planned: PlannedRequest[] = []
  for (const batch of batches) {
    const instructions = buildReviewInstructions(options.config, request.targetLocale, true,
      options.instructionOptions?.pipePluralCategories ?? renderingFor(request.texts).pipePluralCategories)
    const instructionTokens = await measures.input(instructions)
    const firstId = (id: string): string => batch.idMap.get(id)?.[0] ?? id
    const payload = buildReviewPayload(batch, {
      sourceLocale: request.sourceLocale,
      targetLocale: request.targetLocale,
      targetPluralForms: request.targetPluralForms,
      config: options.config,
    }, new Map(batch.items.map(item => [item.id, translationById.get(firstId(item.id)) ?? ''])),
    new Map(batch.items.map(item => [item.id, flagsById.get(firstId(item.id)) ?? []])))
    planned.push({
      requests: 1,
      prefix: prefixOf(options.model, responseShape('review', batch.items, request.targetLocale).name, instructions, instructionTokens, overhead),
      inputTokens: instructionTokens + await measures.input(payload) + overhead,
      outputTokens: Math.ceil(await sumItemTokens(batch, measures.output) * REVIEW_OUTPUT_FACTOR)
        + await reviewResponseOverhead(batch.items.map(item => item.id), measures.output)
        + (options.config.reviewReasoning === 'none' ? 0 : REVIEW_THINKING_ALLOWANCE),
    })
  }
  const requests = applyPromptCache(planned, options.config, options.model)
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
  model: string,
  measures: Measures,
  overhead: number,
  instructionOptions?: InstructionOptions,
  batched = false,
): Promise<PlannedRequest[]> {
  const requests: PlannedRequest[] = []
  const responseWrapperTokens = await measures.output(JSON.stringify({ items: [] }))
  const instructions = buildInstructions(config, { ...(instructionOptions ?? renderingFor(request.texts)), targetLocale: request.targetLocale })
  const instructionTokens = await measures.input(instructions)
  let items = 0
  let itemInput = 0
  let itemOutput = 0
  for (const batch of batches) {
    const payload = buildUserPayload(batch, {
      sourceLocale: request.sourceLocale,
      targetLocale: request.targetLocale,
      targetPluralForms: request.targetPluralForms,
      config,
    })
    const payloadTokens = await measures.input(payload)
    const outputTokens = Math.ceil(await sumItemTokens(batch, measures.output, answerFormFactor) * TRANSLATION_OUTPUT_FACTOR)
      + await sumResponseItemOverhead(batch, measures.output)
    items += batch.items.length
    itemInput += payloadTokens
    itemOutput += outputTokens
    requests.push({
      requests: 1,
      ...(batched ? { batch: true } : { prefix: prefixOf(model, responseShape('translation', batch.items, request.targetLocale).name, instructions, instructionTokens, overhead) }),
      inputTokens: instructionTokens + payloadTokens,
      outputTokens: outputTokens + responseWrapperTokens,
    })
  }
  // Retries: items whose answer failed verification, collected into requests of RETRY_BATCH_SIZE with the earlier attempt
  const retried = Math.floor(items * RETRY_SHARE)
  for (let left = retried; left > 0; left -= RETRY_BATCH_SIZE) {
    const size = Math.min(left, RETRY_BATCH_SIZE)
    const output = Math.ceil(itemOutput / items * size)
    requests.push({
      requests: 1,
      prefix: { ...prefixOf(model, 'translation', instructions, instructionTokens, overhead), followUp: true },
      inputTokens: instructionTokens + Math.ceil(itemInput / items * size) + output + RETRY_PROBLEM_TOKENS * size,
      outputTokens: output + responseWrapperTokens,
    })
  }
  return requests
}

/** `share` of the texts (rounded up), spread evenly */
function flaggedSample<T>(texts: readonly T[], share: number): T[] {
  const count = Math.ceil(Number((texts.length * share).toFixed(6)))
  return Array.from({ length: count }, (_, index) => texts[Math.floor(index * texts.length / count)]!)
}

async function estimateReviews(
  batches: AiBatch[],
  request: TranslateBatchRequest,
  config: AiConfig,
  model: string,
  measures: Measures,
  overhead: number,
  instructionOptions?: InstructionOptions,
): Promise<PlannedRequest[]> {
  const requests: PlannedRequest[] = []
  const instructions = buildReviewInstructions(config, request.targetLocale, config.review === 'flagged',
    instructionOptions?.pipePluralCategories ?? renderingFor(request.texts).pipePluralCategories)
  const instructionTokens = await measures.input(instructions)
  for (const batch of batches) {
    const translations = new Map(batch.items.map(item => [item.id, item.value]))
    const payload = buildReviewPayload(batch, {
      sourceLocale: request.sourceLocale,
      targetLocale: request.targetLocale,
      targetPluralForms: request.targetPluralForms,
      config,
    }, translations)
    const translationGrowth = Math.ceil(await sumItemTokens(batch, measures.input) * (TRANSLATION_OUTPUT_FACTOR - 1))
    requests.push({
      requests: 1,
      prefix: prefixOf(model, responseShape('review', batch.items, request.targetLocale).name, instructions, instructionTokens, overhead),
      inputTokens: instructionTokens + await measures.input(payload) + translationGrowth,
      outputTokens: Math.ceil(await sumItemTokens(batch, measures.output) * REVIEW_OUTPUT_FACTOR)
        + await reviewResponseOverhead(batch.items.map(item => item.id), measures.output)
        + (config.reviewReasoning === 'none' ? 0 : REVIEW_THINKING_ALLOWANCE),
    })
  }
  return requests
}

/** Response items without their text; in a plural request every item has a `forms` list, one entry per category */
async function sumResponseItemOverhead(batch: AiBatch, measure: TokenCounter): Promise<number> {
  const plural = isPluralBatch(batch)
  const tokens = await Promise.all(batch.items.map(item => measure(`${JSON.stringify({ id: item.id, text: '',
    ...(plural && { forms: (formCategories(item) ?? []).map(category => ({ category, text: '' })) }) })},`)))
  return tokens.reduce((total, value) => total + value, 0)
}

async function sumItemTokens(
  batch: AiBatch,
  measure: TokenCounter,
  factor: (item: AiBatch['items'][number]) => number = () => 1,
): Promise<number> {
  const tokens = await Promise.all(batch.items.map(async item => await measure(item.value) * factor(item)))
  return tokens.reduce((total, value) => total + value, 0)
}

function withOverhead(requests: PlannedRequest[], overhead: number): PlannedRequest[] {
  return requests.map(totals => ({ ...totals, inputTokens: totals.inputTokens + overhead }))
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
  let total = 0
  for (const { batch, ...tokens } of requests) {
    const price = meter.priceOf(tokens)
    if (price === null) return null
    total += batch ? price * BATCH_PRICE_FACTOR : price
  }
  return total
}

function addPrices(first: number | null, second: number | null): number | null {
  return first === null || second === null ? null : first + second
}
