import { calcPrice } from '@pydantic/genai-prices'
import { NoObjectGeneratedError } from 'ai'
import type { LanguageModelUsage } from 'ai'
import type { AdapterUsage, TranslateBatchRequest, UsageBilling } from '../../types/adapter.js'

export interface UsageTokens {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
}

export type PriceLookup = (tokens: UsageTokens, modelId: string, providerId: string) => number | null

export function priceLookup(tokens: UsageTokens, modelId: string, providerId: string): number | null {
  return calcPrice({
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_read_tokens: tokens.cacheReadTokens ?? 0,
  }, modelId, { providerId })?.total_price ?? null
}

type UsageSource = unknown

export type UsageProvider = string | { name: string; pricingProviderId: string }

export class UsageMeter {
  private usage: AdapterUsage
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

  add(source: UsageSource, modelId = this.configuredModelId, listPriceUsd?: number): void {
    const failed = NoObjectGeneratedError.isInstance(source) ? source : undefined
    const result = this.isUsageResult(source) ? source : undefined
    const usage = failed?.usage ?? result?.usage
    const datedModelId = failed?.response?.modelId ?? result?.response?.modelId ?? modelId
    const tokens = this.tokens(usage)
    const price = listPriceUsd ?? this.priceOf(tokens, datedModelId)

    const firstRequest = this.usage.requests === 0
    this.usage.requests++
    this.usage.inputTokens += tokens.inputTokens
    this.usage.outputTokens += tokens.outputTokens
    this.usage.cacheReadTokens = (this.usage.cacheReadTokens ?? 0) + (tokens.cacheReadTokens ?? 0)
    this.usage.paidEquivalentUsd = firstRequest ? price : this.addPrice(this.usage.paidEquivalentUsd, price)
    this.usage.costUsd = this.billing !== 'paid'
      ? 0
      : firstRequest ? price : this.addPrice(this.usage.costUsd, price)
    this.currentModelId = datedModelId
    this.usage.model = `${this.providerName}/${datedModelId}`
  }

  get modelId(): string {
    return this.currentModelId
  }

  snapshot(): AdapterUsage {
    return { ...this.usage }
  }

  priceOf(tokens: UsageTokens, modelId = this.configuredModelId): number | null {
    return this.lookup(tokens, modelId, this.pricingProviderId)
  }

  canAfford(estimatedUsd: number | null, budget: TranslateBatchRequest['budget']): boolean {
    if (!budget) return true
    if (estimatedUsd === null || this.usage.paidEquivalentUsd === null) return false
    return budget.spentUsd + this.usage.paidEquivalentUsd + estimatedUsd <= budget.maxCostUsd
  }

  private empty(): AdapterUsage {
    const zeroPrice = this.priceOf({ inputTokens: 0, outputTokens: 0 }, this.configuredModelId)
    return {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costUsd: this.billing !== 'paid' ? 0 : zeroPrice === null ? null : 0,
      paidEquivalentUsd: zeroPrice === null ? null : 0,
      model: `${this.providerName}/${this.configuredModelId}`,
      billing: this.billing,
    }
  }

  private tokens(usage: LanguageModelUsage | undefined): UsageTokens {
    return {
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      cacheReadTokens: usage?.inputTokenDetails.cacheReadTokens ?? 0,
    }
  }

  private addPrice(current: number | null, addition: number | null): number | null {
    return current === null || addition === null ? null : current + addition
  }

  private isUsageResult(source: UsageSource): source is {
    usage?: LanguageModelUsage
    response?: { modelId: string }
  } {
    return typeof source === 'object' && source !== null
  }
}
