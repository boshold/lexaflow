import { APICallError, RetryError } from 'ai'
import type { LanguageModel } from 'ai'
import { createGoogle } from '@ai-sdk/google'
import { createMistral } from '@ai-sdk/mistral'
import { z } from 'zod'
import type { AiConfig, AiProvider, AiTier, ReasoningLevel } from '../../types/config.js'

export interface ProviderLimits {
  rpm: number
  tpm: number
}

export type FatalProviderError = 'auth' | 'model'

export interface DailyQuotaStop {
  message: string
  exhaustedUntil?: number
}

export interface ProviderMeta {
  defaultModel: string
  statusRequest(apiKey: string, model: string): { url: string; headers: Record<string, string> }
  limits(tier: AiTier, model: string): ProviderLimits
  minReasoning(model: string): ReasoningLevel
  providerOptions(context: { instructionsHash: string }): Record<string, Record<string, string | boolean>>
  isDailyQuotaError(error: unknown): boolean
  dailyQuota(error: unknown, now: number): DailyQuotaStop | undefined
  persistentRateLimitMessage(retries: number, detail: string): string
  retryAfterMs(error: unknown): number | undefined
  parseErrorBody(error: unknown): { message?: string }
  classifyFatal(error: unknown): FatalProviderError | undefined
}

interface ProviderDefinition {
  createModel(apiKey: string, model: string): LanguageModel
  meta: ProviderMeta
}

const ErrorBodySchema = z.object({ message: z.string().optional() }).passthrough()
const GoogleErrorDataSchema = z.object({
  error: z.object({
    status: z.string().optional(),
    message: z.string().optional(),
    details: z.array(z.object({
      '@type': z.string().optional(),
      retryDelay: z.string().optional(),
      violations: z.array(z.object({ quotaId: z.string().optional() }).passthrough()).optional(),
    }).passthrough()).optional(),
  }).passthrough(),
}).passthrough()

function apiError(error: unknown): APICallError | undefined {
  const unwrapped = RetryError.isInstance(error) ? error.lastError : error
  return APICallError.isInstance(unwrapped) ? unwrapped : undefined
}

function parseErrorBody(error: unknown): { message?: string } {
  const callError = apiError(error)
  if (!callError) return {}

  const fromData = ErrorBodySchema.safeParse(callError.data)
  if (fromData.success && fromData.data.message !== undefined) return { message: fromData.data.message }
  if (callError.responseBody === undefined) return {}

  try {
    const parsed = ErrorBodySchema.safeParse(JSON.parse(callError.responseBody))
    return parsed.success && parsed.data.message !== undefined ? { message: parsed.data.message } : {}
  } catch {
    return {}
  }
}

function retryAfterHeader(error: APICallError): number | undefined {
  const entry = Object.entries(error.responseHeaders ?? {})
    .find(([name]) => name.toLowerCase() === 'retry-after')
  if (!entry) return undefined

  const seconds = Number(entry[1])
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000

  const date = Date.parse(entry[1])
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
}

function googleData(error: unknown): z.infer<typeof GoogleErrorDataSchema> | undefined {
  const parsed = GoogleErrorDataSchema.safeParse(apiError(error)?.data)
  return parsed.success ? parsed.data : undefined
}

function googleIsDailyQuotaError(error: unknown): boolean {
  const callError = apiError(error)
  const data = googleData(error)
  return callError?.statusCode === 429
    && data?.error.status === 'RESOURCE_EXHAUSTED'
    && (data.error.details ?? []).some(detail =>
      detail['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure'
      && (detail.violations ?? []).some(violation => /PerDay/.test(violation.quotaId ?? '')),
    )
}

function googleDailyQuotaId(error: unknown): string | undefined {
  return (googleData(error)?.error.details ?? [])
    .filter(detail => detail['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure')
    .flatMap(detail => detail.violations ?? [])
    .map(violation => violation.quotaId)
    .find(quotaId => quotaId !== undefined && /PerDay/.test(quotaId))
}

function nextMidnightPacific(now: number): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const parts = Object.fromEntries(formatter.formatToParts(new Date(now)).map(part => [part.type, part.value]))
  if (!parts.year || !parts.month || !parts.day) throw new Error('Cannot resolve Pacific midnight')
  const target = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 1)
  let candidate = target
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidateParts = Object.fromEntries(
      formatter.formatToParts(new Date(candidate)).map(part => [part.type, part.value]),
    )
    const represented = Date.UTC(
      Number(candidateParts.year),
      Number(candidateParts.month) - 1,
      Number(candidateParts.day),
      Number(candidateParts.hour),
      Number(candidateParts.minute),
      Number(candidateParts.second),
    )
    candidate += target - represented
  }
  return candidate
}

function googleRetryAfterMs(error: unknown): number | undefined {
  if (googleIsDailyQuotaError(error)) return undefined
  const callError = apiError(error)
  if (!callError) return undefined
  const headerDelay = retryAfterHeader(callError)
  if (headerDelay !== undefined) return headerDelay

  const retryDelay = (googleData(error)?.error.details ?? [])
    .find(detail => detail['@type'] === 'type.googleapis.com/google.rpc.RetryInfo')
    ?.retryDelay
  const match = retryDelay?.match(/^(\d+(?:\.\d+)?)s$/)
  return match ? Number(match[1]) * 1_000 : undefined
}

function googleMinimumReasoning(model: string): ReasoningLevel {
  if (/^gemini-2\.5-pro(?:$|-)/.test(model)) return 'low'
  const flashVersion = model.match(/^gemini-(\d+)(?:\.(\d+))?-flash(?:$|-)/)
  if (!flashVersion) return 'none'
  const major = Number(flashVersion[1])
  const minor = Number(flashVersion[2] ?? 0)
  if (major < 3) return 'none'
  return major > 3 || minor >= 7 ? 'low' : 'minimal'
}

function googleClassifyFatal(error: unknown): FatalProviderError | undefined {
  const callError = apiError(error)
  if (!callError) return undefined
  const message = googleData(error)?.error.message ?? parseErrorBody(error).message ?? callError.message
  if (callError.statusCode === 403 || (callError.statusCode === 400 && /API key not valid/i.test(message))) {
    return 'auth'
  }
  return callError.statusCode === 404 ? 'model' : undefined
}

function mistralClassifyFatal(error: unknown): FatalProviderError | undefined {
  const callError = apiError(error)
  if (!callError) return undefined
  if (callError.statusCode === 401) return 'auth'
  const message = parseErrorBody(error).message ?? callError.message
  return (callError.statusCode === 400 || callError.statusCode === 404) && /model/i.test(message)
    ? 'model'
    : undefined
}

const PROVIDERS: Record<AiProvider, ProviderDefinition> = {
  google: {
    createModel: (apiKey, model) => createGoogle({ apiKey })(model),
    meta: {
      defaultModel: 'gemini-3.6-flash',
      statusRequest: (apiKey, model) => ({
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}`,
        headers: { 'x-goog-api-key': apiKey },
      }),
      // Approximate defaults, 2026-09. Provider 429 responses are authoritative.
      limits: (tier, model) => {
        if (tier === 'paid') {
          return model === 'gemini-2.5-flash' ? { rpm: 1_000, tpm: 1_000_000 } : { rpm: 150, tpm: 1_000_000 }
        }
        return model === 'gemini-2.5-flash' ? { rpm: 10, tpm: 250_000 } : { rpm: 5, tpm: 250_000 }
      },
      minReasoning: googleMinimumReasoning,
      providerOptions: () => ({}),
      isDailyQuotaError: googleIsDailyQuotaError,
      dailyQuota: (error, now) => {
        if (!googleIsDailyQuotaError(error)) return undefined
        const quotaId = googleDailyQuotaId(error) ?? 'unknown'
        return {
          message: `Gemini daily quota exhausted (quotaId ${quotaId}); resets at midnight Pacific time`,
          exhaustedUntil: nextMidnightPacific(now),
        }
      },
      persistentRateLimitMessage: (retries, detail) =>
        `google rate limit persisted after ${retries} retries (${detail})`,
      retryAfterMs: googleRetryAfterMs,
      parseErrorBody,
      classifyFatal: googleClassifyFatal,
    },
  },
  mistral: {
    createModel: (apiKey, model) => createMistral({ apiKey })(model),
    meta: {
      defaultModel: 'mistral-small-latest',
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
      retryAfterMs: (error) => {
        const callError = apiError(error)
        return callError ? retryAfterHeader(callError) : undefined
      },
      parseErrorBody,
      classifyFatal: mistralClassifyFatal,
    },
  },
}

export function resolveProvider(config: AiConfig): {
  model: LanguageModel
  reviewModel: LanguageModel
  meta: ProviderMeta
} {
  const definition = PROVIDERS[config.provider]
  const model = config.model ?? definition.meta.defaultModel
  const reviewModel = config.reviewModel ?? model
  return {
    model: definition.createModel(config.apiKey, model),
    reviewModel: definition.createModel(config.apiKey, reviewModel),
    meta: definition.meta,
  }
}
