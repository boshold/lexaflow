import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { estimateAiRequest, FLAGGED_REVIEW_SHARE } from '../../../../src/adapters/ai/estimate.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import type { TranslateBatchRequest } from '../../../../src/types/adapter.js'
import type { AiConfig, TranslationConfig } from '../../../../src/types/config.js'
import type { PriceLookup } from '../../../../src/adapters/ai/usage.js'
import { scriptedModel } from './mock-model.js'

const translation: TranslationConfig = { concurrency: 2, retries: 2, failureMode: 'continue' }
const price: PriceLookup = (tokens, model) => {
  const multiplier = model === 'review-model' ? 3 : 1
  return multiplier * (tokens.inputTokens + tokens.outputTokens * 2) / 1_000_000
}
const measure = (text: string): number => Math.ceil(text.length / 10)

function config(overrides: Record<string, unknown> = {}): AiConfig {
  return AiConfigSchema.parse({
    provider: 'google',
    apiKey: 'not-a-real-key',
    tier: 'paid',
    model: 'translation-model',
    review: false,
    batchSize: 2,
    ...overrides,
  })
}

function request(): TranslateBatchRequest {
  return {
    sourceLocale: 'en',
    targetLocale: 'de',
    texts: [
      { id: 'app::save', key: 'save', value: 'Save', context: 'Button' },
      { id: 'app::cancel', key: 'cancel', value: 'Cancel', context: 'Button', note: 'Dismiss dialog' },
      { id: 'app::title', key: 'title', value: 'Dashboard', context: 'Heading' },
    ],
  }
}

afterEach(() => vi.restoreAllMocks())

describe('estimateAiRequest', () => {
  it('snapshots fixed translation batches and pricing', async () => {
    const result = await estimateAiRequest(request(), {
      config: config(),
      model: 'translation-model',
      priceLookup: price,
      countTokens: measure,
    })

    expect(result).toMatchInlineSnapshot(`
      {
        "billing": "paid",
        "costUsd": 0.000448,
        "inputTokens": 412,
        "model": "google/translation-model",
        "outputTokens": 18,
        "paidEquivalentUsd": 0.000448,
        "requests": 2,
      }
    `)
  })

  it('adds one review request and thinking allowance per batch', async () => {
    const withoutReview = await estimateAiRequest(request(), {
      config: config(),
      model: 'translation-model',
      priceLookup: price,
      countTokens: measure,
    })
    const withReview = await estimateAiRequest(request(), {
      config: config({ review: true, reviewModel: 'review-model', reviewReasoning: 'low' }),
      model: 'translation-model',
      reviewModel: 'review-model',
      priceLookup: price,
      countTokens: measure,
    })
    const withoutThinking = await estimateAiRequest(request(), {
      config: config({ review: true, reviewModel: 'review-model', reviewReasoning: 'none' }),
      model: 'translation-model',
      reviewModel: 'review-model',
      priceLookup: price,
      countTokens: measure,
    })

    expect(withReview.requests).toBe(withoutReview.requests * 2)
    expect(withReview.inputTokens).toBeGreaterThan(withoutReview.inputTokens)
    expect(withReview.outputTokens - withoutThinking.outputTokens).toBe(withoutReview.requests * 256)
    expect(withReview.paidEquivalentUsd).toBeGreaterThan(withoutReview.paidEquivalentUsd ?? 0)
  })

  it('review flagged assumes a share of flagged items, grouped into review batches', async () => {
    const many: TranslateBatchRequest = {
      sourceLocale: 'en',
      targetLocale: 'de',
      texts: Array.from({ length: 40 }, (_, index) => ({ id: `app::k${index}`, key: `k${index}`, value: `Value number ${index}` })),
    }
    const options = { model: 'translation-model', reviewModel: 'review-model', priceLookup: price, countTokens: measure }
    const without = await estimateAiRequest(many, { ...options, config: config({ batchSize: 10 }) })
    const all = await estimateAiRequest(many, { ...options, config: config({ batchSize: 10, review: true }) })
    const flagged = await estimateAiRequest(many, { ...options, config: config({ batchSize: 10, review: 'flagged' }) })

    expect(FLAGGED_REVIEW_SHARE).toBe(0.1)
    // 4 translation batches; 10% of 40 items = 4 flagged items in one review batch
    expect(flagged.requests).toBe(without.requests + 1)
    expect(all.requests).toBe(without.requests * 2)
    expect(flagged.inputTokens).toBeGreaterThan(without.inputTokens)
    expect(flagged.inputTokens).toBeLessThan(all.inputTokens)
  })

  it('returns null costs when model pricing is unknown', async () => {
    await expect(estimateAiRequest(request(), {
      config: config(),
      model: 'unknown',
      priceLookup: () => null,
      countTokens: measure,
    })).resolves.toMatchObject({ costUsd: null, paidEquivalentUsd: null })
  })

  it('prices each request on its own so a long-context tier only applies per request', async () => {
    // Synthetic tiered price: 5x for requests above 100 input tokens
    const tiered: PriceLookup = tokens => (tokens.inputTokens > 100 ? 5 : 1) * tokens.inputTokens / 1_000_000
    const texts = Array.from({ length: 6 }, (_, index) => ({ id: `app::k${index}`, key: `k${index}`, value: `Value ${index}` }))
    const result = await estimateAiRequest({ sourceLocale: 'en', targetLocale: 'de', texts }, {
      config: config({ batchSize: 1 }),
      model: 'translation-model',
      priceLookup: tiered,
      countTokens: () => 10,
    })

    expect(result.requests).toBe(6)
    expect(result.inputTokens).toBe(120)
    expect(result.paidEquivalentUsd).toBeCloseTo(120 / 1_000_000, 12)
  })

  it('adds the JSON around each returned item to the output estimate', async () => {
    const texts = ['One', 'Two'].map(value => ({ id: `app::${value}`, key: value, value }))
    const result = await estimateAiRequest({ sourceLocale: 'en', targetLocale: 'de', texts }, {
      config: config(),
      model: 'translation-model',
      priceLookup: price,
      countTokens: () => 10,
    })

    // values ceil(20 * 1.3), plus 10 per {"id":"1","text":""}, and 10 for {"items":[]}
    expect(result.outputTokens).toBe(26 + 2 * 10 + 10)
  })

  it('applies the anthropic token factor and request overhead', async () => {
    const options = { model: 'claude-haiku-5-5', priceLookup: price, countTokens: () => 10 }
    const google = await estimateAiRequest(request(), { ...options, config: config() })
    const anthropic = await estimateAiRequest(request(), {
      ...options,
      config: AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'not-a-real-key', review: false, batchSize: 2 }),
    })

    // 2 requests; google: instructions 10 + payload 10; anthropic: ceil(10 * 1.08) = 11 each, plus 1300
    expect(google).toMatchObject({ requests: 2, inputTokens: 2 * 20 })
    expect(anthropic).toMatchObject({ requests: 2, inputTokens: 2 * (22 + 1300) })
    // output, 2 + 1 items: values ceil(20 * 1.3) + 2 * 10 + 10 and ceil(10 * 1.3) + 10 + 10
    expect(google.outputTokens).toBe(26 + 20 + 10 + 13 + 10 + 10)
    expect(anthropic.outputTokens).toBe(Math.ceil(22 * 1.3) + 22 + 11 + Math.ceil(11 * 1.3) + 11 + 11)
  })

  it('estimates through the adapter without model or fetch calls', async () => {
    const model = scriptedModel([])
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled'))
    const adapter = new AiAdapter(config(), translation, { model, priceLookup: price })

    const result = await adapter.estimate(request())

    expect(result.requests).toBeGreaterThan(0)
    expect(result.inputTokens).toBeGreaterThan(0)
    expect(result.outputTokens).toBeGreaterThan(0)
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('counts the target locale\'s own custom instructions', async () => {
    const perLocale = config({ customInstructions: { '*': ['Global rule.'], pl: ['A long Polish-only rule about noun forms after numbers.'] } })
    const options = { config: perLocale, model: 'translation-model', priceLookup: price, countTokens: measure }
    const polish = await estimateAiRequest({ ...request(), targetLocale: 'pl' }, options)
    const french = await estimateAiRequest({ ...request(), targetLocale: 'fr' }, options)
    expect(polish.inputTokens).toBeGreaterThan(french.inputTokens)
  })

  it('counts the notes of the terms in a batch', async () => {
    const options = (termNotes: Record<string, string>) => ({ config: config({ termNotes }), model: 'translation-model', priceLookup: price, countTokens: measure })
    const without = await estimateAiRequest(request(), options({}))
    const unrelated = await estimateAiRequest(request(), options({ Mouse: 'the pointing device, never the animal' }))
    const matching = await estimateAiRequest(request(), options({ Dashboard: 'the screen with all panels at once' }))
    expect(unrelated.inputTokens).toBe(without.inputTokens)
    expect(matching.inputTokens).toBeGreaterThan(without.inputTokens)
  })
})
