import { describe, expect, it } from 'vitest'
import { sumUsage } from '../../../src/core/usage.js'
import type { AdapterUsage } from '../../../src/types/adapter.js'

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

describe('sumUsage', () => {
  it('carries the billing mode through', () => {
    expect(sumUsage(usage({ billing: 'subscription' }), usage({ billing: 'subscription' })).billing).toBe('subscription')
    expect(sumUsage(usage({ billing: 'paid' }), usage()).billing).toBe('paid')
  })

  it('omits billing when neither side has one', () => {
    expect(sumUsage(usage(), usage())).not.toHaveProperty('billing')
  })
})
