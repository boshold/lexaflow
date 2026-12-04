import { createMistral } from '@ai-sdk/mistral'
import { PROVIDER_INFO } from '../provider-info.js'
import { apiError, parseErrorBody, requireApiKey, retryAfterHeaderMs } from './shared.js'
import type { FatalProviderError, ProviderDefinition } from './shared.js'

function mistralClassifyFatal(error: unknown): FatalProviderError | undefined {
  const callError = apiError(error)
  if (!callError) return undefined
  if (callError.statusCode === 401) return 'auth'
  if (callError.statusCode === 402) return 'billing'
  const message = parseErrorBody(error).message ?? callError.message
  return (callError.statusCode === 400 || callError.statusCode === 404) && /model/i.test(message)
    ? 'model'
    : undefined
}

export const mistral: ProviderDefinition = {
  createModel: (config, model) => createMistral({ apiKey: requireApiKey(config) })(model ?? PROVIDER_INFO.mistral.defaultModel),
  meta: {
    statusRequest: apiKey => ({
      url: 'https://api.mistral.ai/v1/models',
      headers: { authorization: `Bearer ${apiKey}` },
    }),
    // Approximate defaults, 2026-09. Provider 429 responses are authoritative.
    limits: tier => tier === 'free'
      ? { rpm: 60, tpm: 500_000 }
      : { rpm: 300, tpm: 2_000_000 },
    minReasoning: () => 'none',
    providerOptions: ({ instructionsHash }) => ({
      mistral: { strictJsonSchema: true, promptCacheKey: instructionsHash },
    }),
    isDailyQuotaError: () => false,
    dailyQuota: () => undefined,
    persistentRateLimitMessage: (retries, detail) =>
      `mistral rate limit persisted after ${retries} retries (${detail}); if your monthly token cap is reached, access resumes next month`,
    retryAfterMs: retryAfterHeaderMs,
    parseErrorBody,
    classifyFatal: mistralClassifyFatal,
  },
}
