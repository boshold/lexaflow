import { calcPrice } from '@pydantic/genai-prices'
import { MockLanguageModelV4 } from 'ai/test'
import { generateText, NoObjectGeneratedError } from 'ai'
import type { LanguageModelUsage } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { observeUsageError, priceLookup, UsageMeter, withUsageEvidence } from '../../../../src/adapters/ai/usage.js'
import type { PriceLookup } from '../../../../src/adapters/ai/usage.js'

function usage(inputTokens: number, outputTokens: number, cacheReadTokens = 0): LanguageModelUsage {
  return {
    inputTokens,
    totalTokens: inputTokens + outputTokens,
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
    expect(meter.snapshot().attempts?.[0]?.observations[0]).toEqual({ inputTokens: null, outputTokens: null, cacheReadTokens: null, noCacheTokens: null, cacheWriteTokens: null, pricingModel: 'anthropic/requested', costUsd: null, paidEquivalentUsd: null })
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

  it('keeps cache-priced usage unknown when ordinary-input and write allocation is unknown', () => {
    const meter = new UsageMeter('anthropic', 'claude-haiku-5-5', 'paid')
    meter.add(observeUsageError(new Error('partial'), [{ inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, noCacheTokens: null, cacheWriteTokens: null }]))
    expect(meter.snapshot()).toMatchObject({ inputTokens: 100, outputTokens: 20, paidEquivalentUsd: null, costUsd: null })
  })

  it('prices measured generic cache writes using the bundled model tariff', () => {
    const meter = new UsageMeter('anthropic', 'claude-haiku-5-5', 'paid')
    meter.add(observeUsageError(new Error('measured'), [{ inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, noCacheTokens: 0, cacheWriteTokens: 1000, cacheWrite1hTokens: 0 }]))
    const price = calcPrice({ input_tokens: 1000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 1000 }, 'claude-haiku-5-5', { providerId: 'anthropic' })?.total_price
    expect(price).toBe(0.000125)
    expect(meter.snapshot()).toMatchObject({ costUsd: price, paidEquivalentUsd: price })
  })

  it('keeps aggregate writes unknown when distinct cache durations are unresolved', () => {
    const meter = new UsageMeter('anthropic', 'claude-haiku-5-5', 'paid')
    meter.add(observeUsageError(new Error('measured'), [{ inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, noCacheTokens: 0, cacheWriteTokens: 1000 }]))
    expect(meter.snapshot()).toMatchObject({ inputTokens: 1000, costUsd: null, paidEquivalentUsd: null })
  })

  it.each(['raw', 'body'] as const)('retains validated %s duration evidence through SDK observation metadata', async source => {
    const model = new MockLanguageModelV4({ doGenerate: async () => ({
      content: [{ type: 'text', text: 'Hello' }], finishReason: { unified: 'stop', raw: 'stop' }, warnings: [],
      usage: { inputTokens: { total: 1000, noCache: 0, cacheRead: 0, cacheWrite: 1000 }, outputTokens: { total: 0, text: 0, reasoning: 0 },
        ...(source === 'raw' ? { raw: { cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 400 } } } : {}) },
      ...(source === 'body' ? { response: { body: { usage: { cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 400 } } } } } : {}),
    }) })
    const meter = new UsageMeter('anthropic', 'claude-haiku-5-5', 'paid')
    await generateText({ model: withUsageEvidence(model), prompt: 'Fixture', onStepEnd: event => { meter.add(event) } })
    expect(meter.snapshot().costUsd).toBe(calcPrice({ input_tokens: 1000, output_tokens: 0, cache_write_tokens: 1000, cache_write_5m_tokens: 600, cache_write_1h_tokens: 400 }, 'claude-haiku-5-5', { providerId: 'anthropic' })?.total_price)
    expect(meter.snapshot().attempts?.[0]?.observations[0]).toMatchObject({ cacheWrite5mTokens: 600, cacheWrite1hTokens: 400 })
  })

  it('prices measured mixed-duration writes with their separate bundled tariffs', () => {
    const meter = new UsageMeter('anthropic', 'claude-haiku-5-5', 'paid')
    meter.add(observeUsageError(new Error('measured'), [{ inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, noCacheTokens: 0, cacheWriteTokens: 1000, cacheWrite5mTokens: 600, cacheWrite1hTokens: 400 }]))
    expect(meter.snapshot().costUsd).toBe(calcPrice({ input_tokens: 1000, output_tokens: 0, cache_write_tokens: 1000, cache_write_5m_tokens: 600, cache_write_1h_tokens: 400 }, 'claude-haiku-5-5', { providerId: 'anthropic' })?.total_price)
    expect(meter.snapshot().attempts?.[0]?.observations[0]).toMatchObject({ cacheWrite5mTokens: 600, cacheWrite1hTokens: 400 })
  })

  it('uses generic write pricing without unsupported duration requirements', () => {
    const meter = new UsageMeter('openai', 'gpt-6-luna', 'paid')
    meter.add(observeUsageError(new Error('measured'), [{ inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, noCacheTokens: 0, cacheWriteTokens: 1000 }]))
    expect(meter.snapshot().costUsd).toBe(calcPrice({ input_tokens: 1000, output_tokens: 0, cache_write_tokens: 1000 }, 'gpt-6-luna', { providerId: 'openai' })?.total_price)
  })

  it.each([
    { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, noCacheTokens: 100, cacheWriteTokens: null },
    { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, noCacheTokens: null, cacheWriteTokens: 0 },
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: null, noCacheTokens: null, cacheWriteTokens: null },
  ])('infers only cache allocations proved by measured totals: %j', observation => {
    const meter = new UsageMeter('anthropic', 'claude-haiku-5-5', 'paid')
    meter.add(observeUsageError(new Error('measured'), [observation]))
    expect(meter.snapshot().costUsd).toBe(calcPrice({ input_tokens: observation.inputTokens, output_tokens: observation.outputTokens }, 'claude-haiku-5-5', { providerId: 'anthropic' })?.total_price)
  })

  it('does not require unsupported cache-write fields for a model without write pricing', () => {
    const meter = new UsageMeter('mistral', 'mistral-small-latest', 'paid')
    meter.add(observeUsageError(new Error('measured'), [{ inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, noCacheTokens: null, cacheWriteTokens: null }]))
    expect(meter.snapshot().costUsd).toBe(calcPrice({ input_tokens: 100, output_tokens: 20, cache_read_tokens: 0 }, 'mistral-small-latest', { providerId: 'mistral' })?.total_price)
  })

  it('preserves an independent price despite missing cache allocations', () => {
    const meter = new UsageMeter('anthropic', 'claude-haiku-5-5', 'paid')
    meter.add(observeUsageError(new Error('partial'), [{ inputTokens: null, outputTokens: null, cacheReadTokens: null, noCacheTokens: null, cacheWriteTokens: null, listPriceUsd: 0.4 }]))
    expect(meter.snapshot()).toMatchObject({ inputTokens: null, outputTokens: null, costUsd: 0.4, paidEquivalentUsd: 0.4 })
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
