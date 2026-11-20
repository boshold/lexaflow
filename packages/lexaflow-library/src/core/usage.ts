import { z } from 'zod'
import type { AdapterEstimate, AdapterUsage, EstimateRange } from '../types/adapter.js'

export function sumNullable(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b
}

function aggregateBilling(a: AdapterEstimate, b: AdapterEstimate): Pick<AdapterEstimate, 'billing'> {
  const billing = a.requests === 0 ? b.billing : b.requests === 0 ? a.billing :
    a.billing === b.billing ? a.billing : a.billing === 'paid' || b.billing === 'paid' ? 'paid' : undefined
  return billing === undefined ? {} : { billing }
}

export function sumUsage(a: AdapterUsage, b: AdapterUsage): AdapterUsage {
  const hasCacheReadTokens = a.cacheReadTokens !== undefined || b.cacheReadTokens !== undefined
  return {
    requests: a.requests + b.requests,
    ...(a.attempts || b.attempts ? { attempts: [...a.attempts ?? [], ...b.attempts ?? []] } : {}),
    inputTokens: sumNullable(a.inputTokens, b.inputTokens),
    outputTokens: sumNullable(a.outputTokens, b.outputTokens),
    ...(hasCacheReadTokens
      ? { cacheReadTokens: sumNullable(a.cacheReadTokens ?? (a.requests === 0 ? 0 : null), b.cacheReadTokens ?? (b.requests === 0 ? 0 : null)) }
      : {}),
    costUsd: sumNullable(a.costUsd, b.costUsd),
    paidEquivalentUsd: sumNullable(a.paidEquivalentUsd, b.paidEquivalentUsd),
    model: a.requests === 0 || a.model === b.model ? b.model : b.requests === 0 ? a.model : 'multiple',
    ...aggregateBilling(a, b),
  }
}

export function sumEstimate(a: AdapterEstimate, b: AdapterEstimate): AdapterEstimate {
  return {
    requests: a.requests + b.requests,
    inputTokens: sumNullable(a.inputTokens, b.inputTokens),
    outputTokens: sumNullable(a.outputTokens, b.outputTokens),
    ...(a.cacheReadTokens === undefined && b.cacheReadTokens === undefined ? {} : { cacheReadTokens: sumNullable(a.cacheReadTokens ?? 0, b.cacheReadTokens ?? 0) }),
    costUsd: a.costUsd === null || b.costUsd === null ? null : a.costUsd + b.costUsd,
    paidEquivalentUsd: a.paidEquivalentUsd === null || b.paidEquivalentUsd === null
      ? null
      : a.paidEquivalentUsd + b.paidEquivalentUsd,
    model: a.requests === 0 || a.model === b.model ? b.model : b.requests === 0 ? a.model : 'multiple',
    ...aggregateBilling(a, b),
    ...(a.batch === undefined && b.batch === undefined ? {} : { batch: {
      requests: (a.batch?.requests ?? 0) + (b.batch?.requests ?? 0),
      paidEquivalentUsd: a.batch?.paidEquivalentUsd === null || b.batch?.paidEquivalentUsd === null ? null
        : (a.batch?.paidEquivalentUsd ?? 0) + (b.batch?.paidEquivalentUsd ?? 0),
    } }),
    ...(a.range && b.range && { range: sumRange(a.range, b.range) }),
  }
}

function sumRange(a: EstimateRange, b: EstimateRange): EstimateRange {
  const calibrated = a.calibrated && b.calibrated
  return {
    low: sumNullable(a.low, b.low),
    mid: sumNullable(a.mid, b.mid),
    high: sumNullable(a.high, b.high),
    calibrated,
    ...(calibrated && { calibrationItems: Math.min(a.calibrationItems ?? 0, b.calibrationItems ?? 0) }),
  }
}

/** Sum of per-locale estimates, starting from a copy of the first; undefined when there is none */
export function totalEstimate(estimates: readonly AdapterEstimate[]): AdapterEstimate | undefined {
  const [first, ...rest] = estimates
  if (first === undefined) return undefined
  return rest.reduce(sumEstimate, { ...first, ...(first.batch === undefined ? {} : { batch: { ...first.batch } }) })
}

const nullableCount = z.number().nonnegative().nullable()
const UsageSchema = z.object({
  requests: z.number().int().nonnegative(),
  inputTokens: nullableCount, outputTokens: nullableCount, cacheReadTokens: nullableCount.optional(),
  costUsd: nullableCount, paidEquivalentUsd: nullableCount,
  model: z.string(), billing: z.enum(['free', 'paid', 'subscription']).optional(),
  attempts: z.array(z.object({ observations: z.array(z.object({
    inputTokens: nullableCount, outputTokens: nullableCount, cacheReadTokens: nullableCount.optional(),
    noCacheTokens: nullableCount.optional(), cacheWriteTokens: nullableCount.optional(),
    cacheWrite5mTokens: nullableCount.optional(), cacheWrite1hTokens: nullableCount.optional(),
    costUsd: nullableCount, paidEquivalentUsd: nullableCount,
    model: z.string().optional(), pricingModel: z.string(),
  })), kind: z.enum(['translation', 'retry', 'review', 'flagged-review']).optional() })).optional(),
})
const errorUsageKey = Symbol.for('@bosdev/lexaflow/adapter-error-usage')
const operationUsageKey = Symbol.for('@bosdev/lexaflow/adapter-operation-usage')

function parseUsage(value: unknown): AdapterUsage | undefined {
  const parsed = UsageSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

export function withUsage(error: unknown, usage: AdapterUsage): Error {
  const original = error instanceof Error ? error : new Error(String(error))
  const copy: Error = Object.create(Object.getPrototypeOf(original), Object.getOwnPropertyDescriptors(original))
  const snapshot = structuredClone(usage)
  for (const attempt of snapshot.attempts ?? []) {
    for (const observation of attempt.observations) Object.freeze(observation)
    Object.freeze(attempt.observations)
    Object.freeze(attempt)
  }
  if (snapshot.attempts) Object.freeze(snapshot.attempts)
  Object.defineProperty(copy, errorUsageKey, { value: Object.freeze(snapshot), configurable: true })
  return copy
}

export function getErrorUsage(error: unknown): AdapterUsage | undefined {
  return typeof error === 'object' && error !== null
    ? parseUsage(Object.getOwnPropertyDescriptor(error, errorUsageKey)?.value) : undefined
}

export function priorSpend(usage: AdapterUsage | undefined): number | null {
  return usage === undefined || usage.requests === 0 ? 0 : usage.paidEquivalentUsd
}

export function trackOperationUsage<T>(operation: Promise<T>, snapshot: () => AdapterUsage | undefined): Promise<T> {
  Object.defineProperty(operation, operationUsageKey, { value: snapshot })
  return operation
}

export function getOperationUsage(operation: Promise<unknown> | undefined): AdapterUsage | undefined {
  if (operation === undefined) return undefined
  const snapshot: unknown = Object.getOwnPropertyDescriptor(operation, operationUsageKey)?.value
  return typeof snapshot === 'function' ? parseUsage(snapshot()) : undefined
}
