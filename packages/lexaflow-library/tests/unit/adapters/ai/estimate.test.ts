import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { lengthRatio, REASONING_TOKENS_PER_ITEM } from '../../../../src/adapters/ai/cost-model.js'
import { estimateAiRequest, estimateAiReview, FLAGGED_REVIEW_SHARE, RETRY_BATCH_SIZE, RETRY_SECOND_ROUND_SHARE, RETRY_SHARE } from '../../../../src/adapters/ai/estimate.js'
import { responseSchemaJson } from '../../../../src/adapters/ai/response.js'
import { responseShape } from '../../../../src/adapters/ai/prompt.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import type { TranslateBatchRequest } from '../../../../src/types/adapter.js'
import type { AiConfig, TranslationConfig } from '../../../../src/types/config.js'
import type { PriceLookup } from '../../../../src/adapters/ai/usage.js'
import { scriptedModel } from './mock-model.js'
import { translationConfig } from '../../../support/config.js'

const translation: TranslationConfig = translationConfig({ concurrency: 2, retries: 2, failureMode: 'continue' })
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
        "costUsd": 0.000548,
        "inputTokens": 510,
        "model": "google/translation-model",
        "outputTokens": 19,
        "paidEquivalentUsd": 0.000548,
        "range": {
          "calibrated": false,
          "high": 0.0007124,
          "low": 0.00043840000000000003,
          "mid": 0.000548,
        },
        "requests": 2,
      }
    `)
  })

  it('adds one review request per batch and a thinking allowance per item', async () => {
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
    expect(withReview.inputTokens).toBeGreaterThan(known(withoutReview.inputTokens))
    expect(known(withReview.outputTokens) - known(withoutThinking.outputTokens)).toBe(request().texts.length * REASONING_TOKENS_PER_ITEM.low)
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

    expect(FLAGGED_REVIEW_SHARE).toBe(0.02)
    // 4 translation batches; 2% of 40 items, rounded up = 1 flagged item in one review batch
    expect(flagged.requests).toBe(without.requests + 1)
    expect(all.requests).toBe(without.requests * 2)
    expect(flagged.inputTokens).toBeGreaterThan(known(without.inputTokens))
    expect(flagged.inputTokens).toBeLessThan(known(all.inputTokens))
    // ai.reviewFlaggedShare: 30% of 40 items = 12 flagged items in two review batches
    const share = await estimateAiRequest(many, { ...options, config: config({ batchSize: 10, review: 'flagged', reviewFlaggedShare: 0.3 }) })
    expect(share.requests).toBe(without.requests + 2)
  })

  it('adds collected retry requests for 1% of the items, RETRY_BATCH_SIZE per request', async () => {
    const texts = Array.from({ length: 1500 }, (_, index) => ({ id: `app::k${index}`, key: `k${index}`, value: `Value ${index}` }))
    const result = await estimateAiRequest({ sourceLocale: 'en', targetLocale: 'de', texts }, {
      config: config({ batchSize: 100 }),
      model: 'translation-model',
      priceLookup: price,
      countTokens: () => 10,
    })
    expect(RETRY_SHARE).toBe(0.01)
    expect(RETRY_BATCH_SIZE).toBe(10)
    // 15 batches; 15 retried items in requests of 10 and 5; a second round sends 30% of them one by one
    expect(RETRY_SECOND_ROUND_SHARE).toBe(0.3)
    expect(result.requests).toBe(15 + 2 + 4)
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
    // instructions, payload and output schema of 10 each
    expect(result.inputTokens).toBe(180)
    expect(result.paidEquivalentUsd).toBeCloseTo(180 / 1_000_000, 12)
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

  it.each<[string, Array<'one' | 'few' | 'other'>]>([['cs', ['one', 'few', 'other']], ['ja', ['other']]])('estimates a one-form count message in every form of %s', async (targetLocale, categories) => {
    const texts = [{ id: 'app::loans', key: 'loans', value: '<x id="1">count</x> loans', countMessage: true, countVariables: ['count'],
      pipePluralForms: categories.length, ...(categories.length > 1 && { pipePluralCategories: categories }) }]
    const result = await estimateAiRequest({ sourceLocale: 'en', targetLocale, texts }, {
      config: config(),
      model: 'translation-model',
      priceLookup: price,
      countTokens: () => 10,
    })

    // value ceil(10 * forms * language ratio) once (a plural item answers in its forms), plus 10 for the item and 10 for {"items":[]}
    expect(result.outputTokens).toBe(Math.ceil(10 * categories.length * lengthRatio(targetLocale)) + 10 + 10)
  })

  it('applies the anthropic token factors and request overhead', async () => {
    const options = { model: 'claude-haiku-5-5', priceLookup: price, countTokens: () => 10 }
    const google = await estimateAiRequest(request(), { ...options, config: config() })
    const anthropic = await estimateAiRequest(request(), {
      ...options,
      config: AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'not-a-real-key', review: false, batchSize: 2 }),
    })

    // 2 requests; google: instructions, payload and schema 10 each; anthropic: ceil(10 * 1.58) = 16 each, plus 184
    expect(google).toMatchObject({ requests: 2, inputTokens: 2 * 30 })
    expect(anthropic).toMatchObject({ requests: 2, inputTokens: 2 * (48 + 184) })
    // output, 2 + 1 items: each item 10 plus its answer ceil(10 * 1.25) for de, and 10 per request for {"items":[]}
    expect(google.outputTokens).toBe(3 * (10 + 13) + 2 * 10)
    // anthropic: every count ceil(10 * 1.75) = 18, an answer ceil(18 * 1.25) = 23
    expect(anthropic.outputTokens).toBe(3 * (18 + 23) + 2 * 18)
  })

  it('estimates a literal marker offline and respects a budget below its request cost', async () => {
    const model = scriptedModel([])
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled'))
    const adapter = new AiAdapter(config(), translation, { model, priceLookup: price })
    const input = { ...request(), texts: [{ id: 'app::marker', key: 'marker', value: 'Hello <|endoftext|>!' }] }

    const result = await adapter.estimate(input)

    expect(result.requests).toBe(1)
    expect(result.inputTokens).toBeGreaterThan(0)
    expect(result.outputTokens).toBeGreaterThan(0)
    expect(result.paidEquivalentUsd).toBeGreaterThan(0)
    await expect(adapter.translateBatch({ ...input, budget: { maxCostUsd: 1e-9, spentUsd: 0 } }))
      .resolves.toMatchObject({ translations: [], aborted: { reason: 'budget' } })
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('counts the target locale\'s own custom instructions', async () => {
    const perLocale = config({ customInstructions: { '*': ['Global rule.'], pl: ['A long Polish-only rule about noun forms after numbers.'] } })
    const options = { config: perLocale, model: 'translation-model', priceLookup: price, countTokens: measure }
    const polish = await estimateAiRequest({ ...request(), targetLocale: 'pl' }, options)
    const french = await estimateAiRequest({ ...request(), targetLocale: 'fr' }, options)
    expect(polish.inputTokens).toBeGreaterThan(known(french.inputTokens))
  })

  it('counts the notes of the terms in a batch', async () => {
    const options = (termNotes: Record<string, string>) => ({ config: config({ termNotes }), model: 'translation-model', priceLookup: price, countTokens: measure })
    const without = await estimateAiRequest(request(), options({}))
    const unrelated = await estimateAiRequest(request(), options({ Mouse: 'the pointing device, never the animal' }))
    const matching = await estimateAiRequest(request(), options({ Dashboard: 'the screen with all panels at once' }))
    expect(unrelated.inputTokens).toBe(without.inputTokens)
    expect(matching.inputTokens).toBeGreaterThan(known(without.inputTokens))
  })

  it('plans review requests per source and translation, as the review sends them', async () => {
    const texts = [
      { id: 'app::a', key: 'a', value: 'Return', context: 'Button', flags: [] },
      { id: 'app::b', key: 'b', value: 'Return', context: 'Button', flags: [] },
    ]
    const review = (second: string) => estimateAiReview({ sourceLocale: 'en', targetLocale: 'de', texts: [
      { ...texts[0]!, translation: 'Zurückgeben' }, { ...texts[1]!, translation: second }] },
    { config: config({ batchSize: 1 }), model: 'translation-model', countTokens: measure, priceLookup: price })
    expect((await review('Zurückgeben')).requests).toBe(1)
    expect((await review('Zurück')).requests).toBe(2)
  })
})

/** A token count the test needs known */
function known(value: number | null | undefined): number {
  if (value === null || value === undefined) throw new Error('unknown token count')
  return value
}

describe('retry prefix estimates', () => {
  it('includes the plural schema and cached instructions when every first-pass item is plural', async () => {
    const texts: TranslateBatchRequest['texts'] = Array.from({ length: 200 }, (_, i) => ({
      id: String(i), key: 'items' + i, value: 'One loan | Many loans ' + i,
      pipePluralForms: 2, pipePluralCategories: ['one', 'other'],
    }))
    const options = { model: 'claude-haiku-5-5', config: config({ provider: 'anthropic', batchSize: 100, reasoning: 'none' }),
      priceLookup: price }
    const request = { sourceLocale: 'en', targetLocale: 'de', texts }
    const count = (boost: number) => (text: string) => text.startsWith('1. Role') ? boost : 0
    const low = await estimateAiRequest(request, { ...options, countTokens: count(0) })
    const high = await estimateAiRequest(request, { ...options, countTokens: count(1000) })
    const firstPass = await estimateAiRequest({ ...request, texts: texts.slice(0, 50) }, { ...options, countTokens: count(1000) })
    const onePrefix = firstPass.inputTokens
    const unboostedFirstPass = await estimateAiRequest({ ...request, texts: texts.slice(0, 50) }, { ...options, countTokens: count(0) })
    if (high.inputTokens === null || low.inputTokens === null || onePrefix === null || unboostedFirstPass.inputTokens === null) throw new Error('Expected token counts for a priced model')
    expect(high.requests).toBe(3)
    expect(high.inputTokens - low.inputTokens).toBe(3 * (onePrefix - unboostedFirstPass.inputTokens))
    expect(high.cacheReadTokens).toBe(2 * onePrefix)
  })
  it('measures the union of categories when retries collect items from different plural batches', async () => {
    const texts: TranslateBatchRequest['texts'] = Array.from({ length: 200 }, (_, i) => ({
      id: String(i), key: 'items' + i, value: 'Loan | Loans ' + i,
      pipePluralForms: 2, pipePluralCategories: i < 100 ? ['one', 'other'] : ['few', 'many'],
    }))
    const measured = new Set<string>()
    const result = await estimateAiRequest({ sourceLocale: 'en', targetLocale: 'ar', texts }, {
      model: 'translation-model', config: config({ batchSize: 100 }), priceLookup: price,
      countTokens(text) { measured.add(text); return 10 },
    })
    expect(result.requests).toBe(3)
    for (const sample of [texts.slice(0, 1), texts.slice(-1), texts]) {
      const shape = responseShape('translation', sample, 'ar')
      expect(measured.has(await responseSchemaJson('translation', shape))).toBe(true)
    }
  })

})
