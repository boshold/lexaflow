import { NoObjectGeneratedError } from 'ai'
import type { LanguageModelUsage } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { UsageMeter } from '../../../../src/adapters/ai/usage.js'
import type { PriceLookup } from '../../../../src/adapters/ai/usage.js'

function usage(inputTokens: number, outputTokens: number, cacheReadTokens = 0): LanguageModelUsage {
  return {
    inputTokens,
    inputTokenDetails: {
      noCacheTokens: inputTokens - cacheReadTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
    },
    outputTokens,
    outputTokenDetails: { textTokens: outputTokens, reasoningTokens: 0 },
    raw: undefined,
  }
}

const fixturePrice: PriceLookup = (tokens) => (
  (tokens.inputTokens - (tokens.cacheReadTokens ?? 0)) * 1
  + (tokens.cacheReadTokens ?? 0) * 0.25
  + tokens.outputTokens * 2
) / 1_000_000

describe('UsageMeter', () => {
  it('aggregates responses and prices cache reads with the dated response model', () => {
    const lookup = vi.fn(fixturePrice)
    const meter = new UsageMeter('mistral', 'mistral-small-latest', 'paid', lookup)

    meter.add({ usage: usage(100, 20, 40), response: { modelId: 'mistral-small-2603' } })
    meter.add({ usage: usage(50, 10), response: { modelId: 'mistral-small-2603' } })

    expect(meter.snapshot()).toMatchObject({
      requests: 2,
      inputTokens: 150,
      outputTokens: 30,
      cacheReadTokens: 40,
      model: 'mistral/mistral-small-2603',
    })
    expect(meter.snapshot().paidEquivalentUsd).toBeCloseTo(0.00018)
    expect(meter.snapshot().costUsd).toBeCloseTo(0.00018)
    expect(lookup).toHaveBeenCalledWith(expect.any(Object), 'mistral-small-2603', 'mistral')
  })

  it('counts failed structured parses and zeroes billed cost on the free tier', () => {
    const meter = new UsageMeter('google', 'alias', 'free', fixturePrice)
    const error = new NoObjectGeneratedError({
      text: 'invalid',
      response: { id: 'id', timestamp: new Date(0), modelId: 'dated-model' },
      usage: usage(80, 10, 20),
      finishReason: 'stop',
    })

    meter.add(error, 'alias')

    expect(meter.snapshot()).toMatchObject({
      requests: 1,
      inputTokens: 80,
      outputTokens: 10,
      cacheReadTokens: 20,
      paidEquivalentUsd: 0.000085,
      costUsd: 0,
      model: 'google/dated-model',
    })
  })

  it('keeps unknown prices null and rejects an enforceable budget', () => {
    const meter = new UsageMeter('google', 'unknown', 'paid', () => null)
    meter.add({ usage: usage(10, 5), response: { modelId: 'unknown-dated' } })

    expect(meter.snapshot()).toMatchObject({ paidEquivalentUsd: null, costUsd: null })
    expect(meter.canAfford(null, { maxCostUsd: 1, spentUsd: 0 })).toBe(false)
    expect(meter.canAfford(1, undefined)).toBe(true)
  })

  it('uses the configured alias only when response metadata has no dated model', () => {
    const lookup = vi.fn(fixturePrice)
    const meter = new UsageMeter('mistral', 'mistral-small-latest', 'paid', lookup)

    meter.add({ usage: usage(10, 5) })

    expect(lookup).toHaveBeenLastCalledWith(expect.any(Object), 'mistral-small-latest', 'mistral')
    expect(meter.snapshot().model).toBe('mistral/mistral-small-latest')
  })
})
