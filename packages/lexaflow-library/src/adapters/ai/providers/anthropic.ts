import { createAnthropic } from '@ai-sdk/anthropic'
import { PROVIDER_INFO } from '../provider-info.js'
import { apiError, parseNestedErrorBody, requireApiKey, retryAfterHeaderMs } from './shared.js'
import type { FatalProviderError, ProviderDefinition } from './shared.js'

function anthropicClassifyFatal(error: unknown): FatalProviderError | undefined {
  const statusCode = apiError(error)?.statusCode
  if (statusCode === 401 || statusCode === 403) return 'auth'
  return statusCode === 404 ? 'model' : undefined
}

export const anthropic: ProviderDefinition = {
  createModel: (config, model) => createAnthropic({ apiKey: requireApiKey(config) })(model ?? PROVIDER_INFO.anthropic.defaultModel),
  meta: {
    statusRequest: (apiKey, model) => ({
      url: `https://api.anthropic.com/v1/models/${encodeURIComponent(model)}`,
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    }),
    // Roughly usage tier 2, 2026-11. Lower tiers get 429s with retry-after, which the limiter honours; set ai.rateLimit to tune.
    limits: () => ({ rpm: 1_000, tpm: 400_000 }),
    minReasoning: () => 'none',
    providerOptions: () => ({}),
    isDailyQuotaError: () => false,
    dailyQuota: () => undefined,
    persistentRateLimitMessage: (retries, detail) =>
      `anthropic rate limit persisted after ${retries} retries (${detail})`,
    retryAfterMs: retryAfterHeaderMs,
    parseErrorBody: parseNestedErrorBody,
    classifyFatal: anthropicClassifyFatal,
  },
}
