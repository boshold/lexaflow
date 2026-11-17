import { calcPrice } from '@pydantic/genai-prices'
import { NoObjectGeneratedError, wrapLanguageModel, type LanguageModel } from 'ai'
import { z } from 'zod'
import { sumNullable, sumUsage } from '../../core/usage.js'
import type { AdapterUsage, TranslateBatchRequest, UsageBilling, UsageObservationEvidence } from '../../types/adapter.js'

export interface UsageTokens {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
}

export interface UsageObservation {
  noCacheTokens?: number | null
  cacheWriteTokens?: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens?: number | null
  modelId?: string
  listPriceUsd?: number | null
}

const ObservationSchema = z.object({
  noCacheTokens: z.number().nonnegative().nullable().optional(),
  cacheWriteTokens: z.number().nonnegative().nullable().optional(),
  inputTokens: z.number().nonnegative().nullable(),
  outputTokens: z.number().nonnegative().nullable(),
  cacheReadTokens: z.number().nonnegative().nullable().optional(),
  modelId: z.string().optional(),
  listPriceUsd: z.number().nonnegative().nullable().optional(),
})
const observationsKey = Symbol.for('@bosdev/lexaflow/adapter-usage-observations')

export function observeUsageError(error: unknown, observations: readonly UsageObservation[]): Error {
  const original = error instanceof Error ? error : new Error(String(error))
  const copy: Error = Object.create(Object.getPrototypeOf(original), Object.getOwnPropertyDescriptors(original))
  Object.defineProperty(copy, observationsKey, { value: observations.map(row => Object.freeze({ ...row })), configurable: true })
  return copy
}

export function getUsageObservations(error: unknown): readonly UsageObservation[] | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const saved = z.array(ObservationSchema).safeParse(Object.getOwnPropertyDescriptor(error, observationsKey)?.value)
  if (saved.success) return saved.data
  if ('observations' in error) {
    const parsed = z.array(ObservationSchema).safeParse(error.observations)
    if (parsed.success) return parsed.data
  }
  return undefined
}

export function usageObservationsOf(source: unknown, listPriceUsd?: number): readonly UsageObservation[] {
  const failed = NoObjectGeneratedError.isInstance(source) ? source : undefined
  const result = typeof source === 'object' && source !== null ? source : undefined
  const metadata = result && 'providerMetadata' in result ? z.object({ lexaflow: z.object({ usageObservations: z.array(ObservationSchema).optional(), listPriceUsd: z.number().nonnegative().optional() }).optional() }).safeParse(result.providerMetadata) : undefined
  const observed = getUsageObservations(source) ?? (metadata?.success ? metadata.data.lexaflow?.usageObservations : undefined)
  if (observed?.length) return observed
  listPriceUsd ??= metadata?.success ? metadata.data.lexaflow?.listPriceUsd : undefined
  const usage = failed?.usage ?? (result && 'usage' in result ? z.object({
    inputTokens: z.number().optional(), outputTokens: z.number().optional(),
    inputTokenDetails: z.object({ cacheReadTokens: z.number().optional() }).optional(),
  }).safeParse(result.usage) : undefined)
  const tokens = usage && 'success' in usage ? usage.success ? usage.data : undefined : usage
  const response = failed?.response ?? (result && 'response' in result ? z.object({ modelId: z.string().optional() }).safeParse(result.response) : undefined)
  const actualModel = response && 'success' in response ? response.success ? response.data.modelId : undefined : response?.modelId
  return [{ inputTokens: tokens?.inputTokens ?? null, outputTokens: tokens?.outputTokens ?? null,
    cacheReadTokens: tokens?.inputTokenDetails?.cacheReadTokens ?? null,
    ...(actualModel === undefined ? {} : { modelId: actualModel }),
    ...(listPriceUsd === undefined ? {} : { listPriceUsd }) }]
}

export function withUsageEvidence(model: LanguageModel): LanguageModel {
  if (typeof model === 'string') return model
  return wrapLanguageModel({ model, middleware: {
    specificationVersion: 'v4',
    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate()
      const existing = z.array(ObservationSchema).safeParse(result.providerMetadata?.lexaflow?.usageObservations)
      if (existing.success && existing.data.length) return result
      const observation: UsageObservation = {
        inputTokens: result.usage.inputTokens.total ?? null,
        outputTokens: result.usage.outputTokens.total ?? null,
        cacheReadTokens: result.usage.inputTokens.cacheRead ?? null,
        noCacheTokens: result.usage.inputTokens.noCache ?? null,
        cacheWriteTokens: result.usage.inputTokens.cacheWrite ?? null,
        ...(result.response?.modelId === undefined ? {} : { modelId: result.response.modelId }),
      }
      const price = result.providerMetadata?.lexaflow?.listPriceUsd
      if (typeof price === 'number') observation.listPriceUsd = price
      return { ...result, providerMetadata: { ...result.providerMetadata,
        lexaflow: { ...result.providerMetadata?.lexaflow, usageObservations: [{ ...observation }] } } }
    },
  } })
}

export type PriceLookup = (tokens: UsageTokens, modelId: string, providerId: string) => number | null

export function priceLookup(tokens: UsageTokens, modelId: string, providerId: string): number | null {
  return calcPrice({
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_read_tokens: tokens.cacheReadTokens ?? 0,
  }, modelId, { providerId })?.total_price ?? null
}

export type UsageProvider = string | { name: string; pricingProviderId: string }

export class UsageMeter {
  private usage: AdapterUsage
  private readonly rows: AdapterUsage[] = []
  private readonly pending = new Set<number>()
  private currentModelId: string
  private readonly providerName: string
  private readonly pricingProviderId: string

  constructor(
    provider: UsageProvider,
    private readonly configuredModelId: string,
    private readonly billing: UsageBilling,
    private readonly lookup: PriceLookup = priceLookup,
  ) {
    this.providerName = typeof provider === 'string' ? provider : provider.name
    this.pricingProviderId = typeof provider === 'string' ? provider : provider.pricingProviderId
    this.currentModelId = configuredModelId
    this.usage = this.empty()
  }

  begin(): number {
    const index = this.rows.length
    this.add(undefined)
    this.pending.add(index)
    return index
  }

  add(source: unknown, modelId = this.configuredModelId, listPriceUsd?: number, attemptIndex?: number): void {
    const observations = usageObservationsOf(source, listPriceUsd)
    const evidence: UsageObservationEvidence[] = observations.map(observation => {
      const pricingModel = observation.modelId ?? modelId
      const price = observation.listPriceUsd !== undefined ? observation.listPriceUsd :
        observation.inputTokens === null || observation.outputTokens === null || observation.cacheReadTokens == null
          ? null : this.priceOf({ inputTokens: observation.inputTokens, outputTokens: observation.outputTokens, cacheReadTokens: observation.cacheReadTokens }, pricingModel)
      return {
        ...(observation.noCacheTokens === undefined ? {} : { noCacheTokens: observation.noCacheTokens }),
        ...(observation.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: observation.cacheWriteTokens }),
        inputTokens: observation.inputTokens,
        outputTokens: observation.outputTokens,
        cacheReadTokens: observation.cacheReadTokens ?? null,
        ...(observation.modelId === undefined ? {} : { model: `${this.providerName}/${observation.modelId}` }),
        pricingModel: `${this.providerName}/${pricingModel}`,
        costUsd: this.billing === 'paid' ? price : 0,
        paidEquivalentUsd: price,
      }
    })
    const total = evidence.reduce<Pick<AdapterUsage, 'inputTokens' | 'outputTokens' | 'costUsd' | 'paidEquivalentUsd'> & { cacheReadTokens: number | null }>((sum, row) => ({
      inputTokens: sumNullable(sum.inputTokens, row.inputTokens),
      outputTokens: sumNullable(sum.outputTokens, row.outputTokens),
      cacheReadTokens: sumNullable(sum.cacheReadTokens, row.cacheReadTokens ?? null),
      costUsd: sumNullable(sum.costUsd, row.costUsd),
      paidEquivalentUsd: sumNullable(sum.paidEquivalentUsd, row.paidEquivalentUsd),
    }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, paidEquivalentUsd: 0 })
    const models = new Set(evidence.map(row => row.model ?? row.pricingModel))
    const model = models.size === 1 ? evidence[0]!.model ?? evidence[0]!.pricingModel : 'multiple'
    const row = { ...total, requests: 1, model, billing: this.billing, attempts: [{ observations: evidence }] }
    if (attemptIndex === undefined) this.rows.push(row)
    else { this.rows[attemptIndex] = row; this.pending.delete(attemptIndex) }
    this.usage = this.sumRows(this.rows)
    if (observations.length === 1 && observations[0]?.modelId !== undefined) this.currentModelId = observations[0].modelId
  }

  observe(index: number, source: unknown, modelId: string): void {
    this.add(source, modelId, undefined, index)
    this.pending.add(index)
  }

  get modelId(): string { return this.currentModelId }

  snapshot(): AdapterUsage {
    return { ...this.usage, attempts: this.usage.attempts?.map(attempt => ({ observations: attempt.observations.map(row => ({ ...row })) })) }
  }

  priceOf(tokens: UsageTokens, modelId = this.configuredModelId): number | null {
    return this.lookup(tokens, modelId, this.pricingProviderId)
  }

  admissionSnapshot(): AdapterUsage {
    return this.sumRows(this.rows.filter((_, index) => !this.pending.has(index)))
  }

  canAfford(estimatedUsd: number | null, budget: TranslateBatchRequest['budget']): boolean {
    if (!budget) return true
    const usage = this.admissionSnapshot()
    if (estimatedUsd === null || (usage.requests > 0 && usage.paidEquivalentUsd === null)) return false
    return budget.spentUsd + (usage.paidEquivalentUsd ?? 0) + estimatedUsd <= budget.maxCostUsd
  }

  private sumRows(rows: readonly AdapterUsage[]): AdapterUsage {
    const { attempts: _emptyAttempts, ...empty } = this.empty()
    const total = rows.reduce((sum, { attempts: _attempts, ...row }) => sumUsage(sum, row), empty)
    return { ...total, attempts: rows.flatMap(row => row.attempts ?? []) }
  }

  private empty(): AdapterUsage {
    return { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0,
      paidEquivalentUsd: 0, model: `${this.providerName}/${this.configuredModelId}`, billing: this.billing, attempts: [] }
  }

}
