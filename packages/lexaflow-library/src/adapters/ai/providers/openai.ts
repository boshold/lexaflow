import { createOpenAI } from '@ai-sdk/openai'
import { z } from 'zod'
import { PROVIDER_INFO } from '../provider-info.js'
import { apiError, errorBody, parseNestedErrorBody, requireApiKey, retryAfterHeaderMs } from './shared.js'
import type { FatalProviderError, ProviderDefinition } from './shared.js'

const OpenAiErrorSchema = z.object({
  error: z.object({
    type: z.string().nullish(),
    code: z.string().nullish(),
    message: z.string().optional(),
  }).passthrough(),
}).passthrough()

function openAiErrorCode(error: unknown): string | undefined {
  return errorBody(error, (body) => {
    const parsed = OpenAiErrorSchema.safeParse(body)
    return parsed.success ? parsed.data.error.code ?? undefined : undefined
  })
}

function openAiIsInsufficientQuota(error: unknown): boolean {
  return openAiErrorCode(error) === 'insufficient_quota'
}

function openAiClassifyFatal(error: unknown): FatalProviderError | undefined {
  const callError = apiError(error)
  if (!callError) return undefined
  if (callError.statusCode === 401) return 'auth'
  return callError.statusCode === 404 || openAiErrorCode(error) === 'model_not_found' ? 'model' : undefined
}

export const openai: ProviderDefinition = {
  createModel: (config, model) => createOpenAI({ apiKey: requireApiKey(config) })(model ?? PROVIDER_INFO.openai.defaultModel),
  meta: {
    statusRequest: (apiKey, model) => ({
      url: `https://api.openai.com/v1/models/${encodeURIComponent(model)}`,
      headers: { authorization: `Bearer ${apiKey}` },
    }),
    // Approximate defaults, 2026-11. Provider 429 responses are authoritative.
    limits: () => ({ rpm: 500, tpm: 200_000 }),
    minReasoning: () => 'none',
    providerOptions: ({ instructionsHash }) => ({ openai: { promptCacheKey: instructionsHash } }),
    isDailyQuotaError: openAiIsInsufficientQuota,
    dailyQuota: error => openAiIsInsufficientQuota(error)
      ? { message: 'OpenAI account has no remaining credit (insufficient_quota); add credit in the OpenAI billing settings' }
      : undefined,
    persistentRateLimitMessage: (retries, detail) =>
      `openai rate limit persisted after ${retries} retries (${detail})`,
    retryAfterMs: retryAfterHeaderMs,
    parseErrorBody: parseNestedErrorBody,
    classifyFatal: openAiClassifyFatal,
  },
}
