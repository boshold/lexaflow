import { NoObjectGeneratedError } from 'ai'
import type { LanguageModelUsage } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { observeUsageError, priceLookup, UsageMeter } from '../../../../src/adapters/ai/usage.js'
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
  it('keeps unknown contributors null while retaining later measured zero and model evidence', () => {
    const meter = new UsageMeter('anthropic', 'requested', 'paid', fixturePrice)
    meter.add(new Error('No measurements'))
    meter.add({ usage: usage(0, 0), response: { modelId: 'actual' } })
    expect(meter.snapshot()).toMatchObject({ requests: 2, inputTokens: null, outputTokens: null, cacheReadTokens: null, costUsd: null, model: 'multiple' })
    expect(meter.snapshot().attempts?.[0]?.observations[0]).toEqual({ inputTokens: null, outputTokens: null, cacheReadTokens: null, pricingModel: 'anthropic/requested', costUsd: null, paidEquivalentUsd: null })
    expect(meter.snapshot().attempts?.[1]?.observations[0]).toMatchObject({ inputTokens: 0, outputTokens: 0, model: 'anthropic/actual', costUsd: 0 })
  })

  it('keeps explicit prices independently known with unknown token components', () => {
    const meter = new UsageMeter('anthropic', 'requested', 'paid', fixturePrice)
    meter.add(observeUsageError(new Error('Failed'), [{ inputTokens: null, outputTokens: 5, listPriceUsd: 0.2 }]))
    expect(meter.snapshot()).toMatchObject({ requests: 1, inputTokens: null, outputTokens: 5, cacheReadTokens: null, costUsd: 0.2, paidEquivalentUsd: 0.2 })
  })

  it('counts a multi-model observation once and retains every observed model', () => {
    const meter = new UsageMeter('claude-code', 'requested', 'subscription', fixturePrice)
    meter.add(observeUsageError(new Error('Failed'), [
      { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, modelId: 'first', listPriceUsd: 0.1 },
      { inputTokens: 20, outputTokens: null, cacheReadTokens: 0, modelId: 'second' },
    ]))
    expect(meter.snapshot()).toMatchObject({ requests: 1, inputTokens: 30, outputTokens: null, costUsd: 0, paidEquivalentUsd: null, model: 'multiple' })
    expect(meter.snapshot().attempts?.[0]?.observations.map(row => row.model)).toEqual(['claude-code/first', 'claude-code/second'])
  })

  it('replaces a pending unknown attempt once without blocking reserved admission', () => {
    const meter = new UsageMeter('anthropic', 'requested', 'paid', fixturePrice)
    const index = meter.begin()
    expect(meter.snapshot()).toMatchObject({ requests: 1, inputTokens: null })
    expect(meter.canAfford(0.1, { maxCostUsd: 1, spentUsd: 0.1 })).toBe(true)
    meter.add({ usage: usage(10, 5) }, undefined, undefined, index)
    expect(meter.snapshot()).toMatchObject({ requests: 1, inputTokens: 10, outputTokens: 5 })
    expect(meter.snapshot().attempts).toHaveLength(1)
  })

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

  it('reports subscription usage at zero cost with a list-price equivalent', () => {
    const lookup = vi.fn(fixturePrice)
    const meter = new UsageMeter({ name: 'claude-code', pricingProviderId: 'anthropic' }, 'claude-haiku-5-5', 'subscription', lookup)

    expect(meter.snapshot()).toMatchObject({ costUsd: 0, paidEquivalentUsd: 0, billing: 'subscription' })
    meter.add({ usage: usage(100, 20), response: { modelId: 'claude-haiku-5-5' } })

    expect(meter.snapshot()).toMatchObject({
      costUsd: 0,
      model: 'claude-code/claude-haiku-5-5',
      billing: 'subscription',
    })
    expect(meter.snapshot().paidEquivalentUsd).toBeCloseTo(0.00014)
    expect(lookup).toHaveBeenCalledWith(expect.any(Object), 'claude-haiku-5-5', 'anthropic')
  })

  it('uses an explicit request list price instead of the price table', () => {
    const lookup = vi.fn(fixturePrice)
    const meter = new UsageMeter('mistral', 'mistral-small-latest', 'paid', lookup)
    lookup.mockClear()

    meter.add({ usage: usage(100, 20) }, 'mistral-small-latest', 0.5)
    meter.add({ usage: usage(100, 20) }, 'mistral-small-latest', 0.25)

    expect(meter.snapshot()).toMatchObject({ costUsd: 0.75, paidEquivalentUsd: 0.75, billing: 'paid' })
    expect(lookup).not.toHaveBeenCalled()
  })
})

describe('priceLookup', () => {
  it.each([
    ['claude-haiku-5-5', 'anthropic'],
    ['gpt-6-luna', 'openai'],
  ])('prices %s from the bundled price table', (model, provider) => {
    expect(priceLookup({ inputTokens: 1_000, outputTokens: 1_000 }, model, provider)).not.toBeNull()
  })
})
