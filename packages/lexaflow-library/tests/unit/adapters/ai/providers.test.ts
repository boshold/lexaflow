import type { LanguageModel } from 'ai'
import { APICallError, RetryError } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { effectiveTier, PROVIDER_INFO } from '../../../../src/adapters/ai/provider-info.js'
import { getProviderDefinition, resolveProvider } from '../../../../src/adapters/ai/providers/index.js'
import { anthropicBaseUrl } from '../../../../src/adapters/ai/providers/anthropic.js'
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

function config(provider: 'google' | 'mistral' | 'anthropic' | 'openai', overrides: Record<string, unknown> = {}) {
  return AiConfigSchema.parse({ provider, apiKey: 'not-a-real-key', ...overrides })
}

describe('resolveProvider', () => {
  it('resolves provider and review defaults', () => {
    const google = resolveProvider(config('google'))
    expect(modelIdOf(google.model)).toBe('gemini-3.6-flash')
    expect(modelIdOf(google.reviewModel)).toBe('gemini-3.6-flash')

    const mistral = resolveProvider(config('mistral', {
      model: 'mistral-large-latest',
      reviewModel: 'mistral-small-latest',
    }))
    expect(modelIdOf(mistral.model)).toBe('mistral-large-latest')
    expect(modelIdOf(mistral.reviewModel)).toBe('mistral-small-latest')
  })

  it('returns documented rate-limit defaults', () => {
    const google = resolveProvider(config('google')).meta
    expect(google.limits('free', 'gemini-3.6-flash')).toEqual({ rpm: 10, tpm: 250_000 })
    expect(google.limits('paid', 'gemini-3.6-flash')).toEqual({ rpm: 1_000, tpm: 1_000_000 })
    expect(google.limits('paid', 'gemini-3.6-flash-preview-11-2026')).toEqual({ rpm: 1_000, tpm: 1_000_000 })
    expect(google.limits('free', 'gemini-3.5-flash-lite')).toEqual({ rpm: 15, tpm: 250_000 })
    expect(google.limits('paid', 'gemini-3.5-flash-lite')).toEqual({ rpm: 4_000, tpm: 4_000_000 })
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
    expect(resolveProvider(config('google')).meta.statusRequest?.('secret', 'gemini/model')).toEqual({
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini%2Fmodel',
      headers: { 'x-goog-api-key': 'secret' },
    })
    expect(resolveProvider(config('mistral')).meta.statusRequest?.('secret', 'ignored')).toEqual({
      url: 'https://api.mistral.ai/v1/models',
      headers: { authorization: 'Bearer secret' },
    })
  })
})

describe('provider info', () => {
  it('defaults Google to free and Mistral to paid', () => {
    expect(PROVIDER_INFO.google).toEqual({
      kind: 'api',
      label: 'Gemini API',
      apiKeyEnv: 'GOOGLE_AI_TOKEN',
      defaultTier: 'free',
      defaultModel: 'gemini-3.6-flash',
      pricingProviderId: 'google',
    })
    expect(PROVIDER_INFO.mistral).toMatchObject({
      kind: 'api',
      apiKeyEnv: 'MISTRAL_AI_TOKEN',
      defaultTier: 'paid',
      defaultModel: 'mistral-small-latest',
      pricingProviderId: 'mistral',
    })
  })

  it('falls back to the provider default tier only when none is configured', () => {
    expect(effectiveTier({ provider: 'google' })).toBe('free')
    expect(effectiveTier({ provider: 'mistral' })).toBe('paid')
    expect(effectiveTier({ provider: 'mistral', tier: 'free' })).toBe('free')
  })

  it('creates models from the config with the provider default model', () => {
    const definition = getProviderDefinition('mistral')
    expect(modelIdOf(definition.createModel(config('mistral'), undefined))).toBe('mistral-small-latest')
    expect(modelIdOf(definition.createModel(config('mistral'), 'mistral-large-latest'))).toBe('mistral-large-latest')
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

describe('Anthropic provider', () => {
  const meta = resolveProvider(config('anthropic')).meta

  it('describes anthropic as a paid API provider', () => {
    expect(PROVIDER_INFO.anthropic).toEqual({
      kind: 'api',
      label: 'Anthropic API',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      defaultTier: 'paid',
      defaultModel: 'claude-haiku-5-5',
      pricingProviderId: 'anthropic',
      requestOverheadTokens: 184,
      inputTokenFactor: 1.58,
      outputTokenFactor: 1.75,
      explicitPromptCache: true,
    })
    expect(effectiveTier({ provider: 'anthropic' })).toBe('paid')
  })

  it('resolves the default and configured models', () => {
    expect(modelIdOf(resolveProvider(config('anthropic')).model)).toBe('claude-haiku-5-5')
    expect(modelIdOf(resolveProvider(config('anthropic', { model: 'claude-sonnet-5' })).model)).toBe('claude-sonnet-5')
  })

  it('builds the model metadata status request', () => {
    expect(meta.statusRequest?.('secret', 'claude-haiku-5-5')).toEqual({
      url: 'https://api.anthropic.com/v1/models/claude-haiku-5-5',
      headers: { 'x-api-key': 'secret', 'anthropic-version': '2023-06-01' },
    })
  })

  it('sends the status request and the model to ANTHROPIC_BASE_URL like the batch path', () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', ' https://proxy.test/anthropic/v1/ ')
    try {
      expect(meta.statusRequest?.('secret', 'claude-haiku-5-5')?.url).toBe('https://proxy.test/anthropic/v1/models/claude-haiku-5-5')
      expect(anthropicBaseUrl()).toBe('https://proxy.test/anthropic/v1')
    } finally { vi.unstubAllEnvs() }
  })

  it('defaults to usage tier 2 limits', () => {
    expect(meta.limits('free', 'claude-haiku-5-5')).toEqual({ rpm: 1_000, tpm: 400_000 })
    expect(meta.limits('paid', 'claude-haiku-5-5')).toEqual({ rpm: 1_000, tpm: 400_000 })
    expect(meta.minReasoning('claude-haiku-5-5')).toBe('none')
  })

  it('classifies auth and model errors and leaves 429/529 retryable', () => {
    expect(meta.classifyFatal(callError({ statusCode: 401 }))).toBe('auth')
    expect(meta.classifyFatal(callError({ statusCode: 403 }))).toBe('auth')
    expect(meta.classifyFatal(callError({ statusCode: 404 }))).toBe('model')
    expect(meta.classifyFatal(new RetryError({
      message: 'retry failed',
      reason: 'maxRetriesExceeded',
      errors: [callError({ statusCode: 401 })],
    }))).toBe('auth')
    expect(meta.classifyFatal(callError({ statusCode: 429 }))).toBeUndefined()
    expect(meta.classifyFatal(callError({ statusCode: 529 }))).toBeUndefined()
    expect(meta.isDailyQuotaError(callError({ statusCode: 429 }))).toBe(false)
    expect(meta.dailyQuota(callError({ statusCode: 429 }), 0)).toBeUndefined()
  })

  it('reads retry-after in seconds and as a date', () => {
    expect(meta.retryAfterMs(callError({ statusCode: 429, responseHeaders: { 'retry-after': '12' } }))).toBe(12_000)
    vi.useFakeTimers({ now: Date.parse('2026-11-12T10:00:00Z') })
    expect(meta.retryAfterMs(callError({
      statusCode: 429,
      responseHeaders: { 'Retry-After': 'Thu, 12 Nov 2026 10:00:30 GMT' },
    }))).toBe(30_000)
    vi.useRealTimers()
    expect(meta.retryAfterMs(callError({ statusCode: 429 }))).toBeUndefined()
  })

  it('parses nested anthropic error bodies', () => {
    const body = { type: 'error', error: { type: 'not_found_error', message: 'model: claude-nope' } }
    expect(meta.parseErrorBody(callError({ statusCode: 404, data: body }))).toEqual({ message: 'model: claude-nope' })
    expect(meta.parseErrorBody(callError({ statusCode: 404, responseBody: JSON.stringify(body) }))).toEqual({
      message: 'model: claude-nope',
    })
    expect(meta.parseErrorBody(callError({ statusCode: 500, responseBody: 'not-json' }))).toEqual({})
  })

  it('formats persistent rate-limit messages', () => {
    expect(meta.persistentRateLimitMessage(3, 'rate_limit_error')).toBe(
      'anthropic rate limit persisted after 3 retries (rate_limit_error)',
    )
  })
})

describe('OpenAI provider', () => {
  const meta = resolveProvider(config('openai')).meta

  function openAiError(statusCode: number, code: string | null, message = 'request failed', type = 'invalid_request_error'): APICallError {
    return callError({ statusCode, data: { error: { type, code, message } } })
  }

  it('describes openai as a paid API provider', () => {
    expect(PROVIDER_INFO.openai).toEqual({
      kind: 'api',
      label: 'OpenAI API',
      apiKeyEnv: 'OPENAI_API_KEY',
      defaultTier: 'paid',
      defaultModel: 'gpt-6-luna',
      pricingProviderId: 'openai',
    })
    expect(effectiveTier({ provider: 'openai' })).toBe('paid')
  })

  it('resolves the default and configured models', () => {
    expect(modelIdOf(resolveProvider(config('openai')).model)).toBe('gpt-6-luna')
    expect(modelIdOf(resolveProvider(config('openai', { model: 'gpt-6' })).model)).toBe('gpt-6')
  })

  it('builds the model metadata status request', () => {
    expect(meta.statusRequest?.('secret', 'gpt-6-luna')).toEqual({
      url: 'https://api.openai.com/v1/models/gpt-6-luna',
      headers: { authorization: 'Bearer secret' },
    })
  })

  it('returns conservative limits and a prompt cache key', () => {
    expect(meta.limits('paid', 'gpt-6-luna')).toEqual({ rpm: 500, tpm: 200_000 })
    expect(meta.limits('free', 'gpt-6-luna')).toEqual({ rpm: 500, tpm: 200_000 })
    expect(meta.providerOptions({ instructionsHash: 'abc' })).toEqual({ openai: { promptCacheKey: 'abc' } })
  })

  it('classifies auth and model errors', () => {
    expect(meta.classifyFatal(openAiError(401, 'invalid_api_key'))).toBe('auth')
    expect(meta.classifyFatal(openAiError(404, null))).toBe('model')
    expect(meta.classifyFatal(openAiError(400, 'model_not_found'))).toBe('model')
    expect(meta.classifyFatal(callError({
      statusCode: 400,
      responseBody: JSON.stringify({ error: { code: 'model_not_found', message: 'The model does not exist' } }),
    }))).toBe('model')
    expect(meta.classifyFatal(openAiError(400, null))).toBeUndefined()
    expect(meta.classifyFatal(openAiError(429, 'rate_limit_exceeded'))).toBeUndefined()
  })

  it('stops on insufficient_quota regardless of status', () => {
    const quota = openAiError(429, 'insufficient_quota', 'You exceeded your current quota', 'insufficient_quota')
    expect(meta.isDailyQuotaError(quota)).toBe(true)
    expect(meta.isDailyQuotaError(openAiError(403, 'insufficient_quota'))).toBe(true)
    expect(meta.dailyQuota(quota, 0)).toEqual({
      message: expect.stringContaining('insufficient_quota'),
    })
    expect(meta.dailyQuota(quota, 0)).not.toHaveProperty('exhaustedUntil')
  })

  it('keeps ordinary rate limits retryable', () => {
    const rateLimited = openAiError(429, 'rate_limit_exceeded', 'Rate limit reached', 'requests')
    expect(meta.isDailyQuotaError(rateLimited)).toBe(false)
    expect(meta.dailyQuota(rateLimited, 0)).toBeUndefined()
  })

  it('reads retry-after and nested error messages', () => {
    expect(meta.retryAfterMs(callError({ statusCode: 429, responseHeaders: { 'retry-after': '3' } }))).toBe(3_000)
    expect(meta.retryAfterMs(callError({ statusCode: 429 }))).toBeUndefined()
    expect(meta.parseErrorBody(openAiError(429, 'rate_limit_exceeded', 'Rate limit reached'))).toEqual({
      message: 'Rate limit reached',
    })
  })
})

/** A resolved model is an id or a model object */
function modelIdOf(model: LanguageModel): string {
  return typeof model === 'string' ? model : model.modelId
}
