import { APICallError, RetryError } from 'ai'
import type { LanguageModel } from 'ai'
import { z } from 'zod'
import type { AiConfig, AiTier, ReasoningLevel } from '../../../types/config.js'
import { aiKeyMissingError } from '../provider-info.js'
import type { ExecutionControlOptions } from '../../../core/execution-control.js'

export interface ProviderLimits {
  rpm: number
  tpm: number
}

export type FatalProviderError = 'auth' | 'billing' | 'model' | 'sdk-missing' | 'cli-missing' | 'tool-use' | 'unsupported'

export interface DailyQuotaStop {
  message: string
  exhaustedUntil?: number
}

export interface ProviderMeta {
  statusRequest?(apiKey: string, model: string): { url: string; headers: Record<string, string> }
  preflight?(control?: ExecutionControlOptions): Promise<void>
  shouldRetry?(error: unknown): boolean | undefined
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

export interface ProviderDefinition {
  createModel(config: AiConfig, model: string | undefined): LanguageModel
  meta: ProviderMeta
}

const ErrorBodySchema = z.object({ message: z.string().optional() }).passthrough()
const NestedErrorBodySchema = z.object({
  error: z.object({ message: z.string().optional() }).passthrough(),
}).passthrough()

function topLevelMessage(body: unknown): string | undefined {
  const parsed = ErrorBodySchema.safeParse(body)
  return parsed.success ? parsed.data.message : undefined
}

function nestedOrTopLevelMessage(body: unknown): string | undefined {
  const parsed = NestedErrorBodySchema.safeParse(body)
  return (parsed.success ? parsed.data.error.message : undefined) ?? topLevelMessage(body)
}

export function apiError(error: unknown): APICallError | undefined {
  const unwrapped = RetryError.isInstance(error) ? error.lastError : error
  return APICallError.isInstance(unwrapped) ? unwrapped : undefined
}

export function errorBody<T>(error: unknown, extract: (body: unknown) => T | undefined): T | undefined {
  const callError = apiError(error)
  if (!callError) return undefined

  const fromData = extract(callError.data)
  if (fromData !== undefined) return fromData
  if (callError.responseBody === undefined) return undefined

  try {
    return extract(JSON.parse(callError.responseBody))
  } catch {
    return undefined
  }
}

function messageResult(message: string | undefined): { message?: string } {
  return message === undefined ? {} : { message }
}

export function parseErrorBody(error: unknown): { message?: string } {
  return messageResult(errorBody(error, topLevelMessage))
}

export function parseNestedErrorBody(error: unknown): { message?: string } {
  return messageResult(errorBody(error, nestedOrTopLevelMessage))
}

export function retryAfterHeader(error: APICallError): number | undefined {
  const entry = Object.entries(error.responseHeaders ?? {})
    .find(([name]) => name.toLowerCase() === 'retry-after')
  if (!entry) return undefined

  const seconds = Number(entry[1])
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000

  const date = Date.parse(entry[1])
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
}

export function retryAfterHeaderMs(error: unknown): number | undefined {
  const callError = apiError(error)
  return callError ? retryAfterHeader(callError) : undefined
}

export function requireApiKey(config: AiConfig): string {
  if (config.apiKey) return config.apiKey
  throw aiKeyMissingError(config.provider)
}
