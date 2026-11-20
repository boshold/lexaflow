import { describe, expect, it } from 'vitest'
import { sumEstimate, sumUsage, totalEstimate } from '../../../src/core/usage.js'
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
