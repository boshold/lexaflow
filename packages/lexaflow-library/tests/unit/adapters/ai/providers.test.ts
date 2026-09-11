import { APICallError, RetryError } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { resolveProvider } from '../../../../src/adapters/ai/providers.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'

function callError(options: {
  statusCode?: number
  responseHeaders?: Record<string, string>
  responseBody?: string
  data?: unknown
}): APICallError {
  return new APICallError({
    message: 'provider request failed',
    url: 'https://provider.example.test',
    requestBodyValues: {},
    ...options,
  })
}

function googleError(options: {
  statusCode?: number
  status?: string
  message?: string
  details?: Array<Record<string, unknown>>
  responseHeaders?: Record<string, string>
}): APICallError {
  return callError({
    statusCode: options.statusCode,
    responseHeaders: options.responseHeaders,
    data: {
      error: {
        status: options.status,
        message: options.message,
        details: options.details,
      },
    },
  })
}

function config(provider: 'google' | 'mistral', overrides: Record<string, unknown> = {}) {
  return AiConfigSchema.parse({ provider, apiKey: 'not-a-real-key', ...overrides })
}

describe('resolveProvider', () => {
  it('resolves provider and review defaults', () => {
    const google = resolveProvider(config('google'))
    expect(google.model.modelId).toBe('gemini-3.6-flash')
    expect(google.reviewModel.modelId).toBe('gemini-3.6-flash')

    const mistral = resolveProvider(config('mistral', {
      model: 'mistral-large-latest',
      reviewModel: 'mistral-small-latest',
    }))
    expect(mistral.model.modelId).toBe('mistral-large-latest')
    expect(mistral.reviewModel.modelId).toBe('mistral-small-latest')
  })

  it('returns documented rate-limit defaults', () => {
    const google = resolveProvider(config('google')).meta
    expect(google.limits('free', 'gemini-3.6-flash')).toEqual({ rpm: 5, tpm: 250_000 })
    expect(google.limits('paid', 'gemini-3.6-flash')).toEqual({ rpm: 150, tpm: 1_000_000 })
    expect(google.limits('free', 'gemini-2.5-flash')).toEqual({ rpm: 10, tpm: 250_000 })
    expect(google.limits('paid', 'gemini-2.5-flash')).toEqual({ rpm: 1_000, tpm: 1_000_000 })
    expect(google.limits('free', 'gemini-2.5-pro')).toEqual({ rpm: 5, tpm: 250_000 })
    expect(google.limits('paid', 'other')).toEqual({ rpm: 150, tpm: 1_000_000 })

    const mistral = resolveProvider(config('mistral')).meta
    expect(mistral.limits('free', 'anything')).toEqual({ rpm: 60, tpm: 500_000 })
    expect(mistral.limits('paid', 'anything')).toEqual({ rpm: 300, tpm: 2_000_000 })
  })

  it('reports model reasoning minimums', () => {
    const google = resolveProvider(config('google')).meta
    expect(google.minReasoning('gemini-2.5-pro')).toBe('low')
    expect(google.minReasoning('gemini-2.5-pro-preview')).toBe('low')
    expect(google.minReasoning('gemini-3.7-flash')).toBe('low')
    expect(google.minReasoning('gemini-3.8-flash')).toBe('low')
    expect(google.minReasoning('gemini-3.6-flash')).toBe('minimal')
    expect(google.minReasoning('gemini-2.5-flash')).toBe('none')
    expect(resolveProvider(config('mistral')).meta.minReasoning('mistral-small-latest')).toBe('none')
  })

  it('builds provider options', () => {
    expect(resolveProvider(config('google')).meta.providerOptions({ instructionsHash: 'abc' })).toEqual({})
    expect(resolveProvider(config('mistral')).meta.providerOptions({ instructionsHash: 'abc' })).toEqual({
      mistral: { strictJsonSchema: true, promptCacheKey: 'abc' },
    })
  })

  it('builds metadata status requests', () => {
    expect(resolveProvider(config('google')).meta.statusRequest('secret', 'gemini/model')).toEqual({
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini%2Fmodel',
      headers: { 'x-goog-api-key': 'secret' },
    })
    expect(resolveProvider(config('mistral')).meta.statusRequest('secret', 'ignored')).toEqual({
      url: 'https://api.mistral.ai/v1/models',
      headers: { authorization: 'Bearer secret' },
    })
  })
})

describe('Google error classifiers', () => {
  const quotaFailure = {
    '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
    violations: [
      { quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' },
      { quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' },
    ],
  }

  it('detects daily quota when minute and day violations coexist', () => {
    const meta = resolveProvider(config('google')).meta
    const error = googleError({
      statusCode: 429,
      status: 'RESOURCE_EXHAUSTED',
      details: [quotaFailure],
    })
    expect(meta.isDailyQuotaError(error)).toBe(true)
    expect(meta.dailyQuota(error, Date.parse('2026-09-12T06:59:00Z'))).toEqual({
      message: 'Gemini daily quota exhausted (quotaId GenerateRequestsPerDayPerProjectPerModel-FreeTier); resets at midnight Pacific time',
      exhaustedUntil: Date.parse('2026-09-12T07:00:00Z'),
    })
    expect(meta.retryAfterMs(error)).toBeUndefined()
  })

  it('rejects near-matches for daily quota', () => {
    const meta = resolveProvider(config('google')).meta
    expect(meta.dailyQuota(googleError({ statusCode: 429, status: 'RESOURCE_EXHAUSTED' }), 0)).toBeUndefined()
    expect(meta.dailyQuota(googleError({ statusCode: 400, status: 'RESOURCE_EXHAUSTED', details: [quotaFailure] }), 0)).toBeUndefined()
    expect(meta.dailyQuota(googleError({ statusCode: 429, status: 'INVALID_ARGUMENT', details: [quotaFailure] }), 0)).toBeUndefined()
  })

  it('formats persistent rate-limit messages without Mistral guidance', () => {
    expect(resolveProvider(config('google')).meta.persistentRateLimitMessage(2, 'Too many requests')).toBe(
      'google rate limit persisted after 2 retries (Too many requests)',
    )
  })

  it('parses retry-after seconds before RetryInfo', () => {
    const meta = resolveProvider(config('google')).meta
    const error = googleError({
      statusCode: 429,
      status: 'RESOURCE_EXHAUSTED',
      responseHeaders: { 'Retry-After': '12.5' },
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '55s' }],
    })
    expect(meta.retryAfterMs(error)).toBe(12_500)
  })

  it('parses retry-after HTTP dates', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-12T12:00:00.000Z'))
    const error = googleError({
      statusCode: 429,
      responseHeaders: { 'retry-after': 'Sat, 12 Sep 2026 12:00:10 GMT' },
    })
    expect(resolveProvider(config('google')).meta.retryAfterMs(error)).toBe(10_000)
    vi.useRealTimers()
  })

  it('falls back to Google RetryInfo', () => {
    const error = googleError({
      statusCode: 429,
      status: 'RESOURCE_EXHAUSTED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '55s' }],
    })
    expect(resolveProvider(config('google')).meta.retryAfterMs(error)).toBe(55_000)
  })

  it('classifies auth and model errors, including wrapped calls', () => {
    const meta = resolveProvider(config('google')).meta
    expect(meta.classifyFatal(googleError({ statusCode: 400, message: 'API key not valid. Please pass a valid API key.' }))).toBe('auth')
    expect(meta.classifyFatal(googleError({ statusCode: 403, message: 'Permission denied' }))).toBe('auth')
    expect(meta.classifyFatal(googleError({ statusCode: 404, message: 'models/x is not found' }))).toBe('model')
    expect(meta.classifyFatal(googleError({ statusCode: 400, message: 'Invalid request' }))).toBeUndefined()

    const wrapped = new RetryError({
      message: 'retry failed',
      reason: 'errorNotRetryable',
      errors: [googleError({ statusCode: 403 })],
    })
    expect(meta.classifyFatal(wrapped)).toBe('auth')
  })
})

describe('Mistral error classifiers', () => {
  const meta = resolveProvider(config('mistral')).meta

  it('never labels an error as daily quota', () => {
    expect(meta.isDailyQuotaError(callError({ statusCode: 429 }))).toBe(false)
    expect(meta.dailyQuota(callError({ statusCode: 429 }), 0)).toBeUndefined()
  })

  it('formats persistent rate-limit messages with monthly-cap guidance', () => {
    expect(meta.persistentRateLimitMessage(2, 'Requests rate limit exceeded')).toBe(
      'mistral rate limit persisted after 2 retries (Requests rate limit exceeded); if your monthly token cap is reached, access resumes next month',
    )
  })

  it('parses bodies when APICallError.data is absent', () => {
    const error = callError({ statusCode: 429, responseBody: '{"message":"Requests rate limit exceeded"}' })
    expect(meta.parseErrorBody(error)).toEqual({ message: 'Requests rate limit exceeded' })
    expect(meta.parseErrorBody(callError({ responseBody: 'not-json' }))).toEqual({})
  })

  it('parses retry headers', () => {
    expect(meta.retryAfterMs(callError({ responseHeaders: { 'retry-after': '7' } }))).toBe(7_000)
    expect(meta.retryAfterMs(callError({}))).toBeUndefined()
  })

  it('classifies auth and model errors', () => {
    expect(meta.classifyFatal(callError({ statusCode: 401 }))).toBe('auth')
    expect(meta.classifyFatal(callError({ statusCode: 400, responseBody: '{"message":"Unknown model foo"}' }))).toBe('model')
    expect(meta.classifyFatal(callError({ statusCode: 404, responseBody: '{"message":"Model not found"}' }))).toBe('model')
    expect(meta.classifyFatal(callError({ statusCode: 400, responseBody: '{"message":"Invalid prompt"}' }))).toBeUndefined()
  })
})
