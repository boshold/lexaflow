import { describe, it, expect } from 'vitest'
import { groupByContext } from '../../../../src/adapters/deepl/context-grouper.js'

describe('groupByContext', () => {
  it('tier 1: unique context + example → individual requests', () => {
    const texts = [
      { key: 'a', value: 'Hello', context: 'Greeting', example: 'Welcome message' },
      { key: 'b', value: 'Bye', context: 'Farewell', example: 'Goodbye message' },
    ]
    const groups = groupByContext(texts)
    const tier1 = groups.filter((g) => g.tier === 1)
    expect(tier1).toHaveLength(2)
    expect(tier1[0]!.texts).toHaveLength(1)
    expect(tier1[1]!.texts).toHaveLength(1)
  })

  it('tier 2: shared context (no example) → grouped batch', () => {
    const texts = [
      { key: 'a', value: 'Hello', context: 'Nav section' },
      { key: 'b', value: 'About', context: 'Nav section' },
      { key: 'c', value: 'Settings', context: 'Nav section' },
    ]
    const groups = groupByContext(texts)
    const tier2 = groups.filter((g) => g.tier === 2)
    expect(tier2).toHaveLength(1)
    expect(tier2[0]!.texts).toHaveLength(3)
    expect(tier2[0]!.context).toBe('Nav section')
  })

  it('tier 3: no context → large batch', () => {
    const texts = [
      { key: 'a', value: 'Hello' },
      { key: 'b', value: 'World' },
    ]
    const groups = groupByContext(texts)
    const tier3 = groups.filter((g) => g.tier === 3)
    expect(tier3).toHaveLength(1)
    expect(tier3[0]!.texts).toHaveLength(2)
    expect(tier3[0]!.context).toBeUndefined()
  })

  it('mixed tiers: all three tiers in one call', () => {
    const texts = [
      { key: 'a', value: 'Hello', context: 'Greeting', example: 'Hi' },
      { key: 'b', value: 'Nav', context: 'Navigation' },
      { key: 'c', value: 'About', context: 'Navigation' },
      { key: 'd', value: 'Plain' },
    ]
    const groups = groupByContext(texts)
    expect(groups.filter((g) => g.tier === 1)).toHaveLength(1)
    expect(groups.filter((g) => g.tier === 2)).toHaveLength(1)
    expect(groups.filter((g) => g.tier === 3)).toHaveLength(1)
  })
})
