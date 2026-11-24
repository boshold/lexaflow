import { describe, expect, it, vi } from 'vitest'
import { getErrorUsage, getOperationUsage, priorSpend, sumEstimate, sumUsage, totalEstimate, trackOperationUsage, withUsage } from '../../../src/core/usage.js'
import type { AdapterEstimate, AdapterUsage } from '../../../src/types/adapter.js'

function usage(overrides: Partial<AdapterUsage> = {}): AdapterUsage {
  return {
    requests: 1,
    inputTokens: 10,
    outputTokens: 5,
    costUsd: 0,
    paidEquivalentUsd: 0.1,
    model: 'claude-code/claude-haiku-5-5',
    ...overrides,
  }
}

function estimate(overrides: Partial<AdapterEstimate> = {}): AdapterEstimate {
  return { requests: 1, inputTokens: 10, outputTokens: 5, costUsd: 0, paidEquivalentUsd: 0.1, model: 'claude-code/claude-haiku-5-5', ...overrides }
}

describe('sumUsage', () => {
  it('propagates nullable fields and keeps mixed models visible', () => {
    expect(sumUsage(usage({ inputTokens: null, cacheReadTokens: 3 }), usage({ outputTokens: null, model: 'other' }))).toMatchObject({ requests: 2, inputTokens: null, outputTokens: null, cacheReadTokens: null, model: 'multiple' })
    expect(sumEstimate(usage({ inputTokens: null }), usage({ outputTokens: null }))).toMatchObject({ inputTokens: null, outputTokens: null })
  })

  it('carries the billing mode through', () => {
    expect(sumUsage(usage({ billing: 'subscription' }), usage({ billing: 'subscription' })).billing).toBe('subscription')
    expect(sumUsage(usage({ billing: 'paid' }), usage()).billing).toBe('paid')
  })

  it('omits billing when neither side has one', () => {
    expect(sumUsage(usage(), usage())).not.toHaveProperty('billing')
  })

  it('adds measured totals and preserves the order of attempts', () => {
    const translation = { observations: [], kind: 'translation' } satisfies NonNullable<AdapterUsage['attempts']>[number]
    const review = { observations: [], kind: 'review' } satisfies NonNullable<AdapterUsage['attempts']>[number]
    const first = usage({ inputTokens: 20, outputTokens: 7, cacheReadTokens: 3, costUsd: 0.25, paidEquivalentUsd: 0.5, attempts: [translation] })
    const second = usage({ inputTokens: 15, outputTokens: 3, cacheReadTokens: 2, costUsd: 1, paidEquivalentUsd: 2, attempts: [review] })
    expect(sumUsage(first, second)).toEqual(usage({
      requests: 2, inputTokens: 35, outputTokens: 10, cacheReadTokens: 5,
      costUsd: 1.25, paidEquivalentUsd: 2.5, attempts: [translation, review],
    }))
    expect(sumUsage(usage(), second).attempts).toEqual([review])
    expect(sumUsage(first, usage()).attempts).toEqual([translation])
  })

  it('treats a zero-request entry as neutral for cache evidence, model and billing', () => {
    const empty = usage({ requests: 0, inputTokens: 0, outputTokens: 0, paidEquivalentUsd: 0, model: 'empty', billing: 'paid' })
    const measured = usage({ cacheReadTokens: 3, billing: 'subscription' })
    for (const [first, second] of [[empty, measured], [measured, empty]] as const) {
      expect(sumUsage(first, second)).toEqual(measured)
      expect(sumEstimate(first, second)).toEqual(measured)
    }
  })

  it('distinguishes absent cache evidence from unmeasured cache reads on a real request', () => {
    const measured = usage({ cacheReadTokens: 4 })
    for (const missing of [usage(), usage({ cacheReadTokens: null })]) {
      expect(sumUsage(measured, missing).cacheReadTokens).toBeNull()
      expect(sumUsage(missing, measured).cacheReadTokens).toBeNull()
    }
    expect(sumUsage(usage(), usage())).not.toHaveProperty('cacheReadTokens')
  })

  it.each([
    { first: 'free', second: 'paid', expected: 'paid' },
    { first: 'free', second: 'subscription', expected: undefined },
    { first: undefined, second: 'subscription', expected: undefined },
    { first: 'free', second: 'free', expected: 'free' },
  ] satisfies { first: AdapterUsage['billing']; second: AdapterUsage['billing']; expected: AdapterUsage['billing'] }[])(
    'combines billing modes $first and $second symmetrically', ({ first, second, expected }) => {
      for (const [left, right] of [[first, second], [second, first]]) {
        const sum = sumUsage(usage({ billing: left }), usage({ billing: right }))
        if (expected === undefined) expect(sum).not.toHaveProperty('billing')
        else expect(sum.billing).toBe(expected)
      }
    },
  )
})

describe('sumEstimate', () => {
  it('adds numerical fields and preserves mixed models', () => {
    const first = estimate({ requests: 3, inputTokens: 30, outputTokens: 14, costUsd: 0.25, paidEquivalentUsd: 0.5 })
    const second = estimate({ cacheReadTokens: 2, costUsd: 1, paidEquivalentUsd: 2, model: 'other' })
    expect(sumEstimate(first, second)).toEqual(estimate({
      requests: 4, inputTokens: 40, outputTokens: 19, cacheReadTokens: 2, costUsd: 1.25, paidEquivalentUsd: 2.5, model: 'multiple',
    }))
  })

  it('propagates unknown prices without dropping a batch share', () => {
    const batch = estimate({ costUsd: null, paidEquivalentUsd: null, batch: { requests: 1, paidEquivalentUsd: null } })
    const sync = estimate({ costUsd: 1 })
    expect(sumEstimate(batch, sync)).toEqual(estimate({ requests: 2, inputTokens: 20, outputTokens: 10, costUsd: null, paidEquivalentUsd: null, batch: batch.batch }))
    expect(sumEstimate(sync, batch)).toEqual(sumEstimate(batch, sync))
    expect(sumEstimate(sync, sync)).not.toHaveProperty('batch')
  })

  it('keeps a measured batch estimate in either operand', () => {
    const batch = estimate({ batch: { requests: 3, paidEquivalentUsd: 0.25 } })
    const sync = estimate()
    expect(sumEstimate(batch, sync).batch).toEqual(batch.batch)
    expect(sumEstimate(sync, batch).batch).toEqual(batch.batch)
    expect(sumEstimate(batch, estimate({ batch: { requests: 2, paidEquivalentUsd: 0.5 } })).batch)
      .toEqual({ requests: 5, paidEquivalentUsd: 0.75 })
  })

  it('keeps an uncalibrated range and propagates unknown bounds', () => {
    const calibrated = estimate({ range: { low: null, mid: 0.5, high: 1, calibrated: true, calibrationItems: 20 } })
    const generic = estimate({ range: { low: 0.25, mid: 1, high: 2, calibrated: false } })
    expect(sumEstimate(calibrated, generic).range).toEqual({ low: null, mid: 1.5, high: 3, calibrated: false })
    expect(sumEstimate(generic, calibrated).range).toEqual(sumEstimate(calibrated, generic).range)
    expect(sumEstimate(estimate(), calibrated)).not.toHaveProperty('range')
  })
})

describe('totalEstimate', () => {
  it('sums the batch share and cache reads of every locale once', () => {
    const locale = (cacheReadTokens: number) => estimate({ requests: 110, inputTokens: 1000, cacheReadTokens, paidEquivalentUsd: 1.2, costUsd: 1.2, billing: 'paid', batch: { requests: 100, paidEquivalentUsd: 1 } })
    const total = totalEstimate([locale(30), locale(20), locale(10)])
    expect(total).toMatchObject({ requests: 330, inputTokens: 3000, cacheReadTokens: 60, batch: { requests: 300, paidEquivalentUsd: 3 } })
    expect(total?.paidEquivalentUsd).toBeCloseTo(3.6, 10)
  })

  it('sums the range when every locale has one', () => {
    const ranged = (calibrationItems?: number) => estimate({ range: { low: 0.08, mid: 0.1, high: 0.13, calibrated: calibrationItems !== undefined, ...(calibrationItems !== undefined && { calibrationItems }) } })
    const total = totalEstimate([ranged(300), ranged(200)])
    expect(total?.range).toMatchObject({ calibrated: true, calibrationItems: 200 })
    expect(total?.range?.high).toBeCloseTo(0.26, 10)
    expect(totalEstimate([ranged(300), ranged()])?.range).toMatchObject({ calibrated: false })
    expect(totalEstimate([ranged(), estimate()])).not.toHaveProperty('range')
  })

  it('returns a copy for one locale and undefined for none', () => {
    const only = estimate({ batch: { requests: 1, paidEquivalentUsd: 0.05 } })
    expect(totalEstimate([only])).toEqual(only)
    expect(totalEstimate([only])).not.toBe(only)
    expect(totalEstimate([only])?.batch).not.toBe(only.batch)
    expect(totalEstimate([])).toBeUndefined()
  })
})

describe('usage evidence', () => {
  it('keeps a failure snapshot separate from the mutable usage input', () => {
    const observation = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 4, model: 'actual', pricingModel: 'fixture', costUsd: 1, paidEquivalentUsd: 2 }
    const attempt = { observations: [observation], kind: 'retry' } satisfies NonNullable<AdapterUsage['attempts']>[number]
    const originalUsage = usage({ attempts: [attempt] })
    const failure = withUsage('Failed after dispatch', originalUsage)
    observation.outputTokens = 15
    originalUsage.attempts?.push(attempt)
    expect(failure.message).toBe('Failed after dispatch')
    expect(getErrorUsage(failure)).toEqual(usage({ attempts: [{ observations: [{ ...observation, outputTokens: 5 }], kind: 'retry' }] }))
    expect(getErrorUsage('Failed before dispatch')).toBeUndefined()
    expect(getErrorUsage(null)).toBeUndefined()
  })

  it('publishes a deeply immutable failure snapshot to other package instances', () => {
    const key = Symbol.for('@bosdev/lexaflow/adapter-error-usage')
    const cause = new Error('deadline')
    const original = new RangeError('budget exhausted', { cause })
    const observation = { inputTokens: 1, outputTokens: 2, costUsd: null, paidEquivalentUsd: null, pricingModel: 'fixture' }
    const evidence = usage({ attempts: [{ observations: [observation] }] })
    const failure = withUsage(original, evidence)
    expect(failure).toBeInstanceOf(RangeError)
    expect(failure).not.toBe(original)
    expect(failure.cause).toBe(cause)
    expect(Object.getOwnPropertyDescriptor(original, key)).toBeUndefined()
    for (const value of [evidence, evidence.attempts, evidence.attempts?.[0], evidence.attempts?.[0]?.observations, observation]) {
      expect(Object.isFrozen(value)).toBe(false)
    }
    const raw = Object.getOwnPropertyDescriptor(failure, key)
    expect(raw).toEqual({ value: evidence, writable: false, enumerable: false, configurable: true })
    const snapshot: unknown = raw?.value
    const attempts = snapshot && typeof snapshot === 'object' && 'attempts' in snapshot ? snapshot.attempts : undefined
    const attempt: unknown = Array.isArray(attempts) ? attempts[0] : undefined
    const observations = attempt && typeof attempt === 'object' && 'observations' in attempt ? attempt.observations : undefined
    const firstObservation: unknown = Array.isArray(observations) ? observations[0] : undefined
    for (const value of [snapshot, attempts, attempt, observations, firstObservation]) {
      expect(value).toBeTypeOf('object')
      expect(Object.isFrozen(value)).toBe(true)
    }
    expect(getErrorUsage(original)).toBeUndefined()
    expect(getErrorUsage(withUsage(original, usage()))).toEqual(usage())
  })

  it.each([
    { billing: 'free', kind: 'translation' },
    { billing: 'paid', kind: 'retry' },
    { billing: 'subscription', kind: 'review' },
    { billing: undefined, kind: 'flagged-review' },
  ] satisfies { billing: AdapterUsage['billing']; kind: NonNullable<AdapterUsage['attempts']>[number]['kind'] }[])(
    'preserves all observation fields for $kind with $billing billing', async ({ billing, kind }) => {
      const evidence = usage({ billing, attempts: [{ kind, observations: [{
        inputTokens: 11, outputTokens: 3, cacheReadTokens: 2, noCacheTokens: 4,
        cacheWriteTokens: 5, cacheWrite5mTokens: 2, cacheWrite1hTokens: 3,
        costUsd: null, paidEquivalentUsd: 0.25, model: 'served-model', pricingModel: 'priced-model',
      }] }] })
      const error = withUsage(new Error('Provider error'), evidence)
      vi.resetModules()
      const reader = await import('../../../src/core/usage.js')
      expect(reader.getErrorUsage(error)).toEqual(evidence)
    },
  )

  it.each([
    { requests: -1 }, { requests: 1.5 }, { billing: 'unknown' },
    { attempts: [{ observations: [], kind: 'unknown' }] },
  ])('ignores invalid failure evidence from a different package instance (%j)', async badFields => {
    const error = Object.defineProperty(new Error('Provider error'), Symbol.for('@bosdev/lexaflow/adapter-error-usage'), {
      value: { ...usage(), ...badFields },
    })
    vi.resetModules()
    const reader = await import('../../../src/core/usage.js')
    expect(reader.getErrorUsage(error)).toBeUndefined()
  })

  it('tracks the current usage of the original operation without guessing missing spend', async () => {
    const operation = Promise.resolve('finished')
    let snapshot: AdapterUsage | undefined
    expect(getOperationUsage(undefined)).toBeUndefined()
    expect(getOperationUsage(operation)).toBeUndefined()
    expect(trackOperationUsage(operation, () => snapshot)).toBe(operation)
    expect(getOperationUsage(operation)).toBeUndefined()
    expect(priorSpend(undefined)).toBe(0)
    snapshot = usage({ requests: 0, paidEquivalentUsd: null })
    expect(priorSpend(getOperationUsage(operation))).toBe(0)
    snapshot = usage({ paidEquivalentUsd: null })
    expect(priorSpend(getOperationUsage(operation))).toBeNull()
    snapshot = usage({ paidEquivalentUsd: 0.25 })
    expect(priorSpend(getOperationUsage(operation))).toBe(0.25)
    await expect(operation).resolves.toBe('finished')
  })
})
