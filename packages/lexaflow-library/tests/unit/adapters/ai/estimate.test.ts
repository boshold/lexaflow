import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { estimateAiRequest } from '../../../../src/adapters/ai/estimate.js'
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
        "costUsd": 0.000334,
        "inputTokens": 324,
        "model": "google/translation-model",
        "outputTokens": 5,
        "paidEquivalentUsd": 0.000334,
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

  it('returns null costs when model pricing is unknown', async () => {
    await expect(estimateAiRequest(request(), {
      config: config(),
      model: 'unknown',
      priceLookup: () => null,
      countTokens: measure,
    })).resolves.toMatchObject({ costUsd: null, paidEquivalentUsd: null })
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
})
