import { calcPrice } from '@pydantic/genai-prices'
import { NoObjectGeneratedError, wrapLanguageModel, type LanguageModel } from 'ai'
import { z } from 'zod'
import { sumNullable, sumUsage } from '../../core/usage.js'
import type { AdapterUsage, TranslateBatchRequest, UsageBilling, UsageObservationEvidence, UsageRequestKind } from '../../types/adapter.js'

export interface UsageTokens {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  cacheWrite5mTokens?: number
  cacheWrite1hTokens?: number
}

export interface UsageObservation {
  cacheWrite5mTokens?: number | null
  cacheWrite1hTokens?: number | null
  noCacheTokens?: number | null
  cacheWriteTokens?: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens?: number | null
  modelId?: string
  listPriceUsd?: number | null
  /** Answered by the Message Batches API: billed at half the list price */
  batch?: boolean
}

/** Share of the list price billed for a Message Batches request */
export const BATCH_PRICE_FACTOR = 0.5

const ServiceTierSchema = z.object({ service_tier: z.string().nullable().optional() })
function isBatchUsage(raw: unknown): boolean {
  const parsed = ServiceTierSchema.safeParse(raw)
  return parsed.success && parsed.data.service_tier === 'batch'
}

const ObservationSchema = z.object({
  cacheWrite5mTokens: z.number().nonnegative().nullable().optional(),
  cacheWrite1hTokens: z.number().nonnegative().nullable().optional(),
  noCacheTokens: z.number().nonnegative().nullable().optional(),
  cacheWriteTokens: z.number().nonnegative().nullable().optional(),
  inputTokens: z.number().nonnegative().nullable(),
  outputTokens: z.number().nonnegative().nullable(),
  cacheReadTokens: z.number().nonnegative().nullable().optional(),
  modelId: z.string().optional(),
  listPriceUsd: z.number().nonnegative().nullable().optional(),
  batch: z.boolean().optional(),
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
    inputTokens: z.number().optional(), outputTokens: z.number().optional(), raw: z.unknown().optional(),
    inputTokenDetails: z.object({ cacheReadTokens: z.number().optional(), noCacheTokens: z.number().optional(), cacheWriteTokens: z.number().optional() }).optional(),
  }).safeParse(result.usage) : undefined)
  const tokens = usage && 'success' in usage ? usage.success ? usage.data : undefined : usage
  const response = failed?.response ?? (result && 'response' in result ? z.object({ modelId: z.string().optional() }).safeParse(result.response) : undefined)
  const actualModel = response && 'success' in response ? response.success ? response.data.modelId : undefined : response?.modelId
  return [{ inputTokens: tokens?.inputTokens ?? null, outputTokens: tokens?.outputTokens ?? null,
    cacheReadTokens: tokens?.inputTokenDetails?.cacheReadTokens ?? null,
    ...cacheWriteDurations(tokens?.raw, undefined),
    noCacheTokens: tokens?.inputTokenDetails?.noCacheTokens ?? null,
    cacheWriteTokens: tokens?.inputTokenDetails?.cacheWriteTokens ?? null,
    ...(actualModel === undefined ? {} : { modelId: actualModel }),
    ...(isBatchUsage(tokens?.raw) ? { batch: true } : {}),
    ...(listPriceUsd === undefined ? {} : { listPriceUsd }) }]
}

const CacheDurationSchema = z.object({ cache_creation: z.object({
  ephemeral_5m_input_tokens: z.number().nonnegative().nullable().optional(),
  ephemeral_1h_input_tokens: z.number().nonnegative().nullable().optional(),
}).optional() })

function cacheWriteDurations(raw: unknown, body: unknown): Pick<UsageObservation, 'cacheWrite5mTokens' | 'cacheWrite1hTokens'> {
  const response = z.object({ usage: CacheDurationSchema }).safeParse(body)
  const usage = CacheDurationSchema.safeParse(raw)
  const durations = usage.success ? usage.data.cache_creation : undefined
  const observed = durations ?? (response.success ? response.data.usage.cache_creation : undefined)
  return observed === undefined ? {} : {
    ...(observed.ephemeral_5m_input_tokens === undefined ? {} : { cacheWrite5mTokens: observed.ephemeral_5m_input_tokens }),
    ...(observed.ephemeral_1h_input_tokens === undefined ? {} : { cacheWrite1hTokens: observed.ephemeral_1h_input_tokens }),
  }
}

function measuredPricingTokens(observation: UsageObservation, modelId: string, providerId: string): UsageTokens | null {
  const inputTokens = observation.inputTokens
  const outputTokens = observation.outputTokens
  if (inputTokens === null || outputTokens === null) return null
  const allocation = [observation.noCacheTokens ?? null, observation.cacheReadTokens ?? null, observation.cacheWriteTokens ?? null]
  const known = allocation.reduce<number>((sum, value) => sum + (value ?? 0), 0)
  if (known > inputTokens) return null
  const unknown = allocation.filter(value => value === null).length
  if (unknown === 0 && known !== inputTokens) return null
  if (unknown === 1 || known === inputTokens) {
    for (let index = 0; index < allocation.length; index++) if (allocation[index] === null) allocation[index] = inputTokens - known
  }
  const prices = calcPrice({ input_tokens: 0, output_tokens: 0 }, modelId, { providerId })?.model_price
  const writePriced = prices !== undefined && Object.entries(prices).some(([key, value]) => key.startsWith('cache_write_') && value !== undefined)
  const readPriced = prices === undefined || prices.cache_read_mtok !== undefined
  const read = allocation[1]
  const write = allocation[2]
  if ((readPriced && read == null) || (writePriced && write == null)) return null
  if (!writePriced && write != null && write > 0 && prices !== undefined) return null
  let short = observation.cacheWrite5mTokens
  let long = observation.cacheWrite1hTokens
  if (write != null && write > 0 && (prices?.cache_write_5m_mtok !== undefined || prices?.cache_write_1h_mtok !== undefined)) {
    if (short == null && long != null) short = write - long
    if (long == null && short != null) long = write - short
    if (short == null || long == null || short < 0 || long < 0 || short + long !== write) return null
  }
  if (write != null && ((short != null && short > write) || (long != null && long > write) || (short != null && long != null && short + long !== write))) return null
  return { inputTokens, outputTokens,
    ...(read == null ? {} : { cacheReadTokens: read }),
    ...(write == null ? {} : { cacheWriteTokens: write }),
    ...(short == null ? {} : { cacheWrite5mTokens: short }),
    ...(long == null ? {} : { cacheWrite1hTokens: long }),
  }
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
        ...cacheWriteDurations(result.usage.raw, result.response?.body),
        noCacheTokens: result.usage.inputTokens.noCache ?? null,
        cacheWriteTokens: result.usage.inputTokens.cacheWrite ?? null,
        ...(result.response?.modelId === undefined ? {} : { modelId: result.response.modelId }),
        ...(isBatchUsage(result.usage.raw) ? { batch: true } : {}),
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
    ...(tokens.cacheReadTokens === undefined ? {} : { cache_read_tokens: tokens.cacheReadTokens }),
    ...(tokens.cacheWriteTokens === undefined ? {} : { cache_write_tokens: tokens.cacheWriteTokens }),
    ...(tokens.cacheWrite5mTokens === undefined ? {} : { cache_write_5m_tokens: tokens.cacheWrite5mTokens }),
    ...(tokens.cacheWrite1hTokens === undefined ? {} : { cache_write_1h_tokens: tokens.cacheWrite1hTokens }),
  }, modelId, { providerId })?.total_price ?? null
}

export type UsageProvider = string | { name: string; pricingProviderId: string }

export class UsageMeter {
  private usage: AdapterUsage
  private readonly rows: AdapterUsage[] = []
  private readonly pending = new Set<number>()
  private readonly kinds = new Map<number, UsageRequestKind>()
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

  begin(kind?: UsageRequestKind): number {
    const index = this.rows.length
    if (kind !== undefined) this.kinds.set(index, kind)
    this.add(undefined, this.configuredModelId, undefined, undefined, kind)
    this.pending.add(index)
    return index
  }

  add(source: unknown, modelId = this.configuredModelId, listPriceUsd?: number, attemptIndex?: number, requestKind?: UsageRequestKind): void {
    const kind = requestKind ?? (attemptIndex === undefined ? undefined : this.kinds.get(attemptIndex))
    const observations = usageObservationsOf(source, listPriceUsd)
    const evidence: UsageObservationEvidence[] = observations.map(observation => {
      const pricingModel = observation.modelId ?? modelId
      const tokens = measuredPricingTokens(observation, pricingModel, this.pricingProviderId)
      const listed = observation.listPriceUsd !== undefined ? observation.listPriceUsd :
        tokens === null ? null : this.priceOf(tokens, pricingModel)
      const price = listed !== null && observation.batch === true && observation.listPriceUsd === undefined ? listed * BATCH_PRICE_FACTOR : listed
      return {
        ...(observation.cacheWrite5mTokens === undefined ? {} : { cacheWrite5mTokens: observation.cacheWrite5mTokens }),
        ...(observation.cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens: observation.cacheWrite1hTokens }),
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
    const row = { ...total, requests: 1, model, billing: this.billing, attempts: [{ observations: evidence, ...(kind === undefined ? {} : { kind }) }] }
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
    return { ...this.usage, attempts: this.usage.attempts?.map(attempt => ({ ...attempt, observations: attempt.observations.map(row => ({ ...row })) })) }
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
