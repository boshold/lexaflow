import { createGoogle } from '@ai-sdk/google'
import { z } from 'zod'
import type { ReasoningLevel } from '../../../types/config.js'
import { PROVIDER_INFO } from '../provider-info.js'
import { apiError, parseErrorBody, requireApiKey, retryAfterHeader } from './shared.js'
import type { FatalProviderError, ProviderDefinition, ProviderLimits } from './shared.js'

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

type GoogleModelFamily = 'flash-lite' | 'flash' | 'other'

/** By model family, so new versions get their family's limits; pro and unknown models get the strictest */
const GOOGLE_LIMITS: Record<GoogleModelFamily, Record<'free' | 'paid', ProviderLimits>> = {
  'flash-lite': { free: { rpm: 15, tpm: 250_000 }, paid: { rpm: 4_000, tpm: 4_000_000 } },
  'flash': { free: { rpm: 10, tpm: 250_000 }, paid: { rpm: 1_000, tpm: 1_000_000 } },
  'other': { free: { rpm: 5, tpm: 250_000 }, paid: { rpm: 150, tpm: 1_000_000 } },
}

function googleModelFamily(model: string): GoogleModelFamily {
  const name = model.toLowerCase().replace(/^models\//, '')
  if (!name.startsWith('gemini-')) return 'other'
  if (/-flash-lite(?:-|$)/.test(name)) return 'flash-lite'
  return /-flash(?:-|$)/.test(name) ? 'flash' : 'other'
}

function googleClassifyFatal(error: unknown): FatalProviderError | undefined {
  const callError = apiError(error)
  if (!callError) return undefined
  const message = googleData(error)?.error.message ?? parseErrorBody(error).message ?? callError.message
  if (callError.statusCode === 401 || callError.statusCode === 403 || (callError.statusCode === 400 && /API key not valid/i.test(message))) {
    return 'auth'
  }
  return callError.statusCode === 404 ? 'model' : undefined
}

export const google: ProviderDefinition = {
  createModel: (config, model) => createGoogle({ apiKey: requireApiKey(config) })(model ?? PROVIDER_INFO.google.defaultModel),
  meta: {
    statusRequest: (apiKey, model) => ({
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}`,
      headers: { 'x-goog-api-key': apiKey },
    }),
    // Approximate defaults, 2026-09. Provider 429 responses are authoritative.
    limits: (tier, model) => GOOGLE_LIMITS[googleModelFamily(model)][tier],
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
}
