import { createAnthropic } from '@ai-sdk/anthropic'
import { ANTHROPIC_BASE_URL } from '../batch-client.js'
import { PROVIDER_INFO } from '../provider-info.js'
import { apiError, parseNestedErrorBody, requireApiKey, retryAfterHeaderMs } from './shared.js'
import type { FatalProviderError, ProviderDefinition } from './shared.js'

function anthropicClassifyFatal(error: unknown): FatalProviderError | undefined {
  const statusCode = apiError(error)?.statusCode
  if (statusCode === 401 || statusCode === 403) return 'auth'
  return statusCode === 404 ? 'model' : undefined
}

/** `ANTHROPIC_BASE_URL` or the public API; every Anthropic call (sync, batch, status) goes here */
export function anthropicBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.ANTHROPIC_BASE_URL?.trim() || ANTHROPIC_BASE_URL).replace(/\/+$/, '')
}

export const anthropic: ProviderDefinition = {
  createModel: (config, model) => createAnthropic({ apiKey: requireApiKey(config), baseURL: anthropicBaseUrl() })(model ?? PROVIDER_INFO.anthropic.defaultModel),
  meta: {
    statusRequest: (apiKey, model) => ({
      url: `${anthropicBaseUrl()}/models/${encodeURIComponent(model)}`,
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
