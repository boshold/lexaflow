import type { AdapterEstimate, AdapterUsage } from '../types/adapter.js'

function sumNullable(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b
}

export function sumUsage(a: AdapterUsage, b: AdapterUsage): AdapterUsage {
  const hasCacheReadTokens = a.cacheReadTokens !== undefined || b.cacheReadTokens !== undefined
  return {
    requests: a.requests + b.requests,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(hasCacheReadTokens
      ? { cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0) }
      : {}),
    costUsd: sumNullable(a.costUsd, b.costUsd),
    paidEquivalentUsd: sumNullable(a.paidEquivalentUsd, b.paidEquivalentUsd),
    model: b.model,
    ...(b.billing ?? a.billing ? { billing: b.billing ?? a.billing } : {}),
  }
}

export function sumEstimate(a: AdapterEstimate, b: AdapterEstimate): AdapterEstimate {
  return {
    requests: a.requests + b.requests,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costUsd: a.costUsd === null || b.costUsd === null ? null : a.costUsd + b.costUsd,
    paidEquivalentUsd: a.paidEquivalentUsd === null || b.paidEquivalentUsd === null
      ? null
      : a.paidEquivalentUsd + b.paidEquivalentUsd,
    model: b.model,
    ...(b.billing ?? a.billing ? { billing: b.billing ?? a.billing } : {}),
  }
}
