import { APICallError } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { resolveProvider } from '../../../../src/adapters/ai/providers.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import { ConfigError } from '../../../../src/core/errors.js'
import type { TranslateBatchRequest } from '../../../../src/types/adapter.js'
import type { AiConfig, TranslationConfig } from '../../../../src/types/config.js'
import { scriptedModel } from './mock-model.js'

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
}))

vi.mock('../../../../src/utils/logger.js', () => ({
  createLogger: () => loggerMocks,
}))

const translation: TranslationConfig = { concurrency: 2, retries: 2, failureMode: 'continue' }

function config(provider: 'google' | 'mistral', overrides: Record<string, unknown> = {}): AiConfig {
  return AiConfigSchema.parse({ provider, apiKey: 'not-a-real-key', review: false, ...overrides })
}

function request(values: string[] = ['Hello']): TranslateBatchRequest {
  return {
    sourceLocale: 'en',
    targetLocale: 'de',
    texts: values.map((value, index) => ({ id: `app::key${index}`, key: `key${index}`, value })),
  }
}

function output(...texts: string[]): { json: unknown } {
  return { json: { items: texts.map((text, index) => ({ id: String(index + 1), text })) } }
}

function corrections(...texts: string[]): { json: unknown } {
  return {
    json: {
      corrections: texts.map((text, index) => ({ id: String(index + 1), text, reason: 'Improved' })),
    },
  }
}

function rateLimitError(options: {
  provider?: 'google' | 'mistral'
  retryAfter?: string
  daily?: boolean
  message?: string
} = {}): APICallError {
  const message = options.message ?? 'Requests rate limit exceeded'
  return new APICallError({
    message,
    url: 'https://provider.test',
    requestBodyValues: {},
    statusCode: 429,
    responseHeaders: options.retryAfter === undefined ? undefined : { 'retry-after': options.retryAfter },
    data: options.daily
      ? {
          error: {
            status: 'RESOURCE_EXHAUSTED',
            message,
            details: [{
              '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
              violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }],
            }],
          },
        }
      : options.provider === 'mistral'
        ? { message, code: 1300 }
        : { error: { message } },
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('AiAdapter', () => {
  it.each(['google', 'mistral'] as const)('translates through a %s model instance', async (provider) => {
    const model = scriptedModel([output('Hallo')], { provider, modelId: 'test-model' })
    const adapter = new AiAdapter(config(provider, { model: 'test-model' }), translation, { model })

    await expect(adapter.translateBatch(request())).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Hallo' }],
      usage: { requests: 1, inputTokens: 10, outputTokens: 5 },
    })
    expect(adapter.name).toBe('ai')
    expect(adapter.capabilities).toEqual({ pluralGeneration: true, usage: true })
  })

  it('ignores unknown ids and retries missing ids', async () => {
    const model = scriptedModel([
      { json: { items: [{ id: 'unknown', text: 'Nein' }] } },
      output('Hallo'),
    ])
    const adapter = new AiAdapter(config('google'), translation, { model })

    await expect(adapter.translateBatch(request())).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Hallo' }],
    })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('retries placeholder damage then reports a verification error', async () => {
    const model = scriptedModel([output('Hallo'), output('Noch falsch'), output('Falsch')])
    const adapter = new AiAdapter(config('google'), translation, { model })

    const result = await adapter.translateBatch(request(['Hello <x id="1">name</x>']))
    expect(result.translations).toEqual([])
    expect(result.errors?.[0]).toMatchObject({ id: 'app::key0' })
    expect(result.errors?.[0]?.error).toMatch(/^verify: placeholder .* missing after 2 attempts$/)
    expect(model.doGenerateCalls).toHaveLength(3)
  })

  it('repairs tag names locally and fans out duplicates', async () => {
    const model = scriptedModel([output('Hallo <x id="1">Name</x>')])
    const adapter = new AiAdapter(config('google'), translation, { model })
    const input = request(['Hello <x id="1">name</x>', 'Hello <x id="1">name</x>'])

    await expect(adapter.translateBatch(input)).resolves.toMatchObject({
      translations: [
        { id: 'app::key0', translatedValue: 'Hallo <x id="1">name</x>' },
        { id: 'app::key1', translatedValue: 'Hallo <x id="1">name</x>' },
      ],
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('resends invalid JSON once and then splits the batch', async () => {
    const model = scriptedModel([
      { json: 'invalid' },
      { json: 'still invalid' },
      { json: { items: [{ id: '1', text: 'Eins' }] } },
      { json: { items: [{ id: '2', text: 'Zwei' }] } },
    ])
    const adapter = new AiAdapter(config('google', { batchSize: 10 }), translation, { model })

    const result = await adapter.translateBatch(request(['One', 'Two']))
    expect(result.translations).toHaveLength(2)
    expect(result.usage).toMatchObject({ requests: 4, inputTokens: 40, outputTokens: 20 })
    expect(model.doGenerateCalls).toHaveLength(4)
    const secondPrompt = model.doGenerateCalls[1]!.prompt
    expect(JSON.stringify(secondPrompt)).toContain('previous answer was not valid JSON')
  })

  it('splits immediately on a length finish reason', async () => {
    const model = scriptedModel([
      { json: { items: [] }, finishReason: 'length' },
      { json: { items: [{ id: '1', text: 'Eins' }] } },
      { json: { items: [{ id: '2', text: 'Zwei' }] } },
    ])
    const adapter = new AiAdapter(config('google'), translation, { model })

    expect((await adapter.translateBatch(request(['One', 'Two']))).translations).toHaveLength(2)
    expect(model.doGenerateCalls).toHaveLength(3)
  })

  it('passes clamped reasoning and provider options', async () => {
    const model = scriptedModel([output('Hallo')])
    const adapter = new AiAdapter(
      config('mistral', { reasoning: 'medium', model: 'mistral-small-latest' }),
      translation,
      { model },
    )
    await adapter.translateBatch(request())

    expect(model.doGenerateCalls[0]).toMatchObject({
      reasoning: 'medium',
      providerOptions: { mistral: { strictJsonSchema: true } },
    })
    expect(model.doGenerateCalls[0]!.providerOptions?.mistral?.promptCacheKey).toEqual(expect.any(String))
  })

  it('raises reasoning to the model minimum', async () => {
    const model = scriptedModel([output('Hallo')])
    const adapter = new AiAdapter(
      config('google', { reasoning: 'none', model: 'gemini-2.5-pro' }),
      translation,
      { model },
    )
    await adapter.translateBatch(request())
    expect(model.doGenerateCalls[0]!.reasoning).toBe('low')
  })

  it('applies review-model corrections with clamped review reasoning', async () => {
    const model = scriptedModel([output('Sichern')], { modelId: 'translation-dated' })
    const reviewModel = scriptedModel([corrections('Speichern')], { modelId: 'review-dated' })
    const adapter = new AiAdapter(config('google', {
      review: true,
      reviewModel: 'gemini-2.5-pro',
      reviewReasoning: 'none',
    }), translation, { model, reviewModel })

    await expect(adapter.translateBatch(request())).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Speichern' }],
      usage: { requests: 2, inputTokens: 20, outputTokens: 10, model: 'google/review-dated' },
    })
    expect(reviewModel.doGenerateCalls[0]).toMatchObject({
      reasoning: 'low',
      maxOutputTokens: undefined,
    })
    expect(JSON.stringify(reviewModel.doGenerateCalls[0]!.prompt)).toContain('\\"translation\\":\\"Sichern\\"')
    expect(loggerMocks.debug).toHaveBeenCalledWith('Review request en → de: 1 item(s)')
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.stringMatching(/^Review response en → de: 1 correction\(s\), \d+ms$/),
    )
    const logs = loggerMocks.debug.mock.calls.flat().join('\n')
    expect(logs).not.toContain('not-a-real-key')
    expect(logs).not.toContain('Sichern')
  })

  it('reviews canonical duplicates once and fans corrections out', async () => {
    const model = scriptedModel([output('Hallo')])
    const reviewModel = scriptedModel([corrections('Guten Tag')])
    const adapter = new AiAdapter(config('google', { review: true }), translation, { model, reviewModel })

    await expect(adapter.translateBatch(request(['Hello', 'Hello']))).resolves.toMatchObject({
      translations: [
        { id: 'app::key0', translatedValue: 'Guten Tag' },
        { id: 'app::key1', translatedValue: 'Guten Tag' },
      ],
      usage: { requests: 2 },
    })
    const prompt = JSON.stringify(reviewModel.doGenerateCalls[0]!.prompt)
    expect(prompt.match(/\\"source\\":\\"Hello\\"/g)).toHaveLength(1)
  })

  it('skips a review after retried 5xx failures', async () => {
    vi.useFakeTimers()
    const unavailable = () => new APICallError({
      message: 'unavailable', url: 'https://provider.test', requestBodyValues: {}, statusCode: 503,
    })
    const model = scriptedModel([output('Hallo')])
    const reviewModel = scriptedModel([unavailable(), unavailable(), unavailable()])
    const adapter = new AiAdapter(config('google', { review: true }), translation, { model, reviewModel })
    const pending = adapter.translateBatch(request())
    await vi.runAllTimersAsync()

    await expect(pending).resolves.toMatchObject({
      translations: [{ translatedValue: 'Hallo' }],
      usage: { requests: 1 },
    })
    expect(reviewModel.doGenerateCalls).toHaveLength(3)
    expect(loggerMocks.warn).toHaveBeenCalledWith('de: review skipped for batch 1/1 (unavailable)')
  })

  it('stops after a review budget check and keeps first-pass translations', async () => {
    const fixedPrice = ({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }) =>
      inputTokens + outputTokens === 0 ? 0 : 0.6
    const model = scriptedModel([output('Hallo')])
    const reviewModel = scriptedModel([corrections('Guten Tag')])
    const adapter = new AiAdapter(config('google', { review: true }), translation, {
      model, reviewModel, priceLookup: fixedPrice,
    })

    await expect(adapter.translateBatch({
      ...request(), budget: { maxCostUsd: 1.1, spentUsd: 0 },
    })).resolves.toMatchObject({
      translations: [{ translatedValue: 'Hallo' }],
      usage: { requests: 1 },
      aborted: { reason: 'budget' },
    })
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
  })

  it('does not send a review request when review is disabled', async () => {
    const model = scriptedModel([output('Hallo')])
    const reviewModel = scriptedModel([corrections('Unused')])
    const adapter = new AiAdapter(config('google', { review: false }), translation, { model, reviewModel })

    await adapter.translateBatch(request())
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
    expect(loggerMocks.debug).not.toHaveBeenCalledWith(expect.stringMatching(/^Review (?:request|response)/))
  })

  it('reports a persistently missing id with the response prefix', async () => {
    const model = scriptedModel([
      { json: { items: [] } },
      { json: { items: [] } },
      { json: { items: [] } },
    ])
    const adapter = new AiAdapter(config('google'), translation, { model })
    const result = await adapter.translateBatch(request())
    expect(result.errors).toEqual([{
      id: 'app::key0',
      error: 'response: id missing from model output after 2 attempts',
    }])
  })

  it('throws provider-prefixed fatal errors without exposing the key', async () => {
    const auth = new APICallError({
      message: 'rejected',
      url: 'https://provider.test',
      requestBodyValues: {},
      statusCode: 403,
      data: { error: { message: 'Permission denied' } },
    })
    const model = scriptedModel([auth])
    const adapter = new AiAdapter(config('google'), translation, { model })

    const error = await adapter.translateBatch(request()).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw new Error('Expected adapter error')
    expect(error.message).toMatch(/^google: Provider rejected API key/)
    expect(error.message).not.toContain('not-a-real-key')
  })

  it('throws a provider-prefixed unknown-model error', async () => {
    const missing = new APICallError({
      message: 'not found',
      url: 'https://provider.test',
      requestBodyValues: {},
      statusCode: 404,
      data: { error: { message: 'Model not found' } },
    })
    const adapter = new AiAdapter(
      config('google', { model: 'missing-model' }),
      translation,
      { model: scriptedModel([missing]) },
    )
    await expect(adapter.translateBatch(request())).rejects.toThrow(
      'google: model "missing-model" not found',
    )
  })

  it('retries statusless retryable API failures after 2, 4, and 8 seconds', async () => {
    vi.useFakeTimers()
    const unavailable = () => new APICallError({
      message: 'unavailable',
      url: 'https://provider.test',
      requestBodyValues: {},
      isRetryable: true,
    })
    const model = scriptedModel([unavailable(), unavailable(), unavailable(), output('Hallo')])
    const adapter = new AiAdapter(config('google'), { ...translation, retries: 3 }, { model })
    const pending = adapter.translateBatch(request())
    await vi.advanceTimersByTimeAsync(0)
    expect(model.doGenerateCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(model.doGenerateCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(model.doGenerateCalls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(3_999)
    expect(model.doGenerateCalls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(model.doGenerateCalls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(7_999)
    expect(model.doGenerateCalls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({
      translations: [{ translatedValue: 'Hallo' }],
    })
    expect(model.doGenerateCalls).toHaveLength(4)
    vi.useRealTimers()
  })

  it('retries 5xx API failures', async () => {
    vi.useFakeTimers()
    const unavailable = new APICallError({
      message: 'unavailable',
      url: 'https://provider.test',
      requestBodyValues: {},
      statusCode: 503,
    })
    const model = scriptedModel([unavailable, output('Hallo')])
    const adapter = new AiAdapter(config('google'), translation, { model })
    const pending = adapter.translateBatch(request())
    await vi.runAllTimersAsync()
    await expect(pending).resolves.toMatchObject({
      translations: [{ translatedValue: 'Hallo' }],
    })
    expect(model.doGenerateCalls).toHaveLength(2)
    vi.useRealTimers()
  })

  it('respects and caps a server-provided 429 wait', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const model = scriptedModel([rateLimitError({ retryAfter: '999' }), output('Hallo')])
    const adapter = new AiAdapter(config('google'), translation, { model })
    const pending = adapter.translateBatch(request())
    await vi.advanceTimersByTimeAsync(119_999)
    expect(model.doGenerateCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({ translations: [{ translatedValue: 'Hallo' }] })
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(loggerMocks.debug).toHaveBeenCalledWith('Retrying translation request in 120.0s (1/2)')
  })

  it('shares rate-limit overrides across concurrent batches', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const model = scriptedModel([output('Erste'), output('Zweite')])
    const adapter = new AiAdapter(
      config('google', { batchSize: 1, rateLimit: { rpm: 1 } }),
      { ...translation, concurrency: 2 },
      { model },
    )
    const pending = adapter.translateBatch(request(['First', 'Second']))
    await vi.advanceTimersByTimeAsync(0)
    expect(model.doGenerateCalls).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(59_999)
    expect(model.doGenerateCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({ translations: expect.any(Array) })
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(loggerMocks.debug).toHaveBeenCalledWith('Rate limiter waiting 60.0s')
  })

  it('resolves separate translation and review-model limits', () => {
    const configured = config('google', { model: 'translate-model', reviewModel: 'review-model' })
    const baseMeta = resolveProvider(configured).meta
    const limits = vi.fn(baseMeta.limits)

    new AiAdapter(configured, translation, {
      model: scriptedModel([output('unused')]),
      meta: { ...baseMeta, limits },
    })

    expect(limits).toHaveBeenCalledWith('free', 'translate-model')
    expect(limits).toHaveBeenCalledWith('free', 'review-model')
  })

  it('returns partial translations when Google daily quota is exhausted', async () => {
    const model = scriptedModel([output('Erste'), rateLimitError({ daily: true })])
    const adapter = new AiAdapter(
      config('google', { batchSize: 1 }),
      { ...translation, concurrency: 1 },
      { model },
    )

    await expect(adapter.translateBatch(request(['First', 'Second']))).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Erste' }],
      aborted: {
        reason: 'quota',
        message: expect.stringContaining('GenerateRequestsPerDayPerProjectPerModel-FreeTier'),
      },
    })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('returns partial translations when the next request exceeds the budget', async () => {
    const model = scriptedModel([output('Erste'), output('Zweite')])
    const fixedPrice = ({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }) =>
      inputTokens + outputTokens === 0 ? 0 : 0.6
    const adapter = new AiAdapter(
      config('google', { batchSize: 1 }),
      { ...translation, concurrency: 1 },
      { model, priceLookup: fixedPrice },
    )

    await expect(adapter.translateBatch({
      ...request(['First', 'Second']),
      budget: { maxCostUsd: 1.1, spentUsd: 0 },
    })).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Erste' }],
      usage: { requests: 1, paidEquivalentUsd: 0.6, costUsd: 0 },
      aborted: { reason: 'budget', message: expect.stringContaining('budget $1.10 reached') },
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('prices later budget reservations with the dated response model', async () => {
    const model = scriptedModel([output('Erste'), output('Zweite')], { modelId: 'mistral-small-2603' })
    const priceByModel = (
      { inputTokens, outputTokens }: { inputTokens: number; outputTokens: number },
      modelId: string,
    ) => {
      if (inputTokens + outputTokens === 0) return 0
      return modelId === 'mistral-small-2603' ? 0.7 : 0.4
    }
    const adapter = new AiAdapter(
      config('mistral', { model: 'mistral-small-latest', batchSize: 1 }),
      { ...translation, concurrency: 1 },
      { model, priceLookup: priceByModel },
    )

    await expect(adapter.translateBatch({
      ...request(['First', 'Second']),
      budget: { maxCostUsd: 1.2, spentUsd: 0 },
    })).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Erste' }],
      usage: { requests: 1, paidEquivalentUsd: 0.7, model: 'mistral/mistral-small-2603' },
      aborted: { reason: 'budget', message: expect.stringContaining('list price ($1.40') },
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('reserves budget before concurrent requests start', async () => {
    const model = scriptedModel([output('Erste'), output('Zweite')])
    const fixedPrice = ({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }) =>
      inputTokens + outputTokens === 0 ? 0 : 0.6
    const adapter = new AiAdapter(
      config('google', { batchSize: 1 }),
      { ...translation, concurrency: 2 },
      { model, priceLookup: fixedPrice },
    )

    const result = await adapter.translateBatch({
      ...request(['First', 'Second']),
      budget: { maxCostUsd: 1.1, spentUsd: 0 },
    })

    expect(result.translations).toHaveLength(1)
    expect(result).toMatchObject({
      usage: { requests: 1, paidEquivalentUsd: 0.6 },
      aborted: { reason: 'budget' },
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('stops before the first request when budget pricing is unknown', async () => {
    const model = scriptedModel([output('Unused')])
    const adapter = new AiAdapter(config('google', { model: 'unknown' }), translation, {
      model,
      priceLookup: () => null,
    })

    await expect(adapter.translateBatch({
      ...request(),
      budget: { maxCostUsd: 1, spentUsd: 0 },
    })).resolves.toMatchObject({
      translations: [],
      usage: { requests: 0, paidEquivalentUsd: null },
      aborted: {
        reason: 'budget',
        message: 'Cannot enforce maxCost: no price data for google/unknown',
      },
    })
    expect(model.doGenerateCalls).toHaveLength(0)
  })

  it('keeps a valid same-batch item when a missing sibling hits daily quota', async () => {
    const model = scriptedModel([output('Erste'), rateLimitError({ daily: true })])
    const adapter = new AiAdapter(
      config('google', { batchSize: 2 }),
      { ...translation, concurrency: 2 },
      { model },
    )

    await expect(adapter.translateBatch(request(['First', 'Second']))).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Erste' }],
      aborted: { reason: 'quota' },
    })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('keeps a successful split half when its sibling hits daily quota', async () => {
    const model = scriptedModel([
      { json: 'invalid' },
      { json: 'still invalid' },
      output('Erste'),
      rateLimitError({ daily: true }),
    ])
    const adapter = new AiAdapter(config('google', { batchSize: 2 }), translation, { model })

    await expect(adapter.translateBatch(request(['First', 'Second']))).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Erste' }],
      aborted: { reason: 'quota' },
    })
    expect(model.doGenerateCalls).toHaveLength(4)
  })

  it('skips requests until Google exhaustion expires at midnight Pacific', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-12T06:59:00Z'))
    const model = scriptedModel([rateLimitError({ daily: true }), output('Hallo')])
    const adapter = new AiAdapter(config('google'), translation, { model })

    await expect(adapter.translateBatch(request())).resolves.toMatchObject({ aborted: { reason: 'quota' } })
    await expect(adapter.translateBatch(request())).resolves.toMatchObject({ aborted: { reason: 'quota' } })
    expect(model.doGenerateCalls).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(60_000)
    await expect(adapter.translateBatch(request())).resolves.toMatchObject({
      translations: [{ translatedValue: 'Hallo' }],
    })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('stops after persistent Mistral 429 responses with the monthly-cap hint', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const model = scriptedModel([
      rateLimitError({ provider: 'mistral' }),
      rateLimitError({ provider: 'mistral' }),
      rateLimitError({ provider: 'mistral' }),
    ])
    const adapter = new AiAdapter(config('mistral'), translation, { model })
    const pending = adapter.translateBatch(request())
    await vi.runAllTimersAsync()

    await expect(pending).resolves.toMatchObject({
      aborted: {
        reason: 'quota',
        message: expect.stringMatching(/^mistral rate limit persisted after 2 retries.*monthly token cap/),
      },
    })
    expect(model.doGenerateCalls).toHaveLength(3)
  })

  it('stops immediately at an explicit RPD limit', async () => {
    const model = scriptedModel([output('Erste'), output('Should not run')])
    const adapter = new AiAdapter(
      config('google', { batchSize: 1, rateLimit: { rpd: 1 } }),
      { ...translation, concurrency: 1 },
      { model },
    )

    await expect(adapter.translateBatch(request(['First', 'Second']))).resolves.toMatchObject({
      translations: [{ translatedValue: 'Erste' }],
      aborted: { reason: 'quota', message: 'explicit daily request limit of 1 exhausted' },
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('stops before starting another batch after an exhausted item in abort mode', async () => {
    const model = scriptedModel([
      output('Broken'),
      output('Still broken'),
      output('Broken again'),
      output('Should not run'),
    ])
    const adapter = new AiAdapter(
      config('google', { batchSize: 1 }),
      { concurrency: 1, retries: 2, failureMode: 'abort' },
      { model },
    )

    await expect(adapter.translateBatch(request([
      'Hello <x id="1">name</x>',
      'Second batch',
    ]))).rejects.toThrow(/^google: verify:/)
    expect(model.doGenerateCalls).toHaveLength(3)
  })

  it('does not retry later failed items in the same batch in abort mode', async () => {
    const model = scriptedModel([
      output('Broken first', 'Broken second'),
      output('Still broken'),
      output('Broken again'),
      output('Should not retry second item'),
    ])
    const adapter = new AiAdapter(
      config('google', { batchSize: 2 }),
      { concurrency: 1, retries: 2, failureMode: 'abort' },
      { model },
    )

    await expect(adapter.translateBatch(request([
      'First <x id="1">name</x>',
      'Second <x id="2">count</x>',
    ]))).rejects.toThrow(/^google: verify:/)
    expect(model.doGenerateCalls).toHaveLength(3)
    const retryPrompts = model.doGenerateCalls.slice(1).map(call => JSON.stringify(call.prompt))
    expect(retryPrompts.every(prompt => prompt.includes('key0'))).toBe(true)
    expect(retryPrompts.every(prompt => !prompt.includes('key1'))).toBe(true)
  })

  it('does not request the second split half after the first fails in abort mode', async () => {
    const model = scriptedModel([
      { json: 'invalid batch' },
      { json: 'invalid batch again' },
      { json: 'invalid first half' },
      { json: 'invalid first half again' },
      output('Should not request second half'),
    ])
    const adapter = new AiAdapter(
      config('google', { batchSize: 2 }),
      { concurrency: 1, retries: 2, failureMode: 'abort' },
      { model },
    )

    await expect(adapter.translateBatch(request(['First', 'Second']))).rejects.toThrow(
      /^google: response:/,
    )
    expect(model.doGenerateCalls).toHaveLength(4)
  })

  it('validates config with ConfigError', () => {
    const model = scriptedModel([output('Hallo')])
    const adapter = new AiAdapter(config('google'), translation, { model })
    expect(() => adapter.validateConfig({ provider: 'google', apiKey: '' })).toThrow(ConfigError)
  })

  it.each([
    ['google', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash', 'x-goog-api-key'],
    ['mistral', 'https://api.mistral.ai/v1/models', 'authorization'],
  ] as const)('checks %s status with metadata fetch', async (provider, url, header) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }))
    const adapter = new AiAdapter(config(provider), translation, { model: scriptedModel([output('unused')]) })

    await expect(adapter.checkStatus()).resolves.toEqual({ available: true })
    expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'GET' }))
    const init = fetchMock.mock.calls[0]![1]
    expect(new Headers(init?.headers).has(header)).toBe(true)
    fetchMock.mockRestore()
  })

  it('returns status errors without throwing', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }))
    const adapter = new AiAdapter(config('mistral'), translation, { model: scriptedModel([output('unused')]) })
    await expect(adapter.checkStatus()).resolves.toEqual({ available: false, error: 'HTTP 401' })
    fetchMock.mockRestore()
  })
})
