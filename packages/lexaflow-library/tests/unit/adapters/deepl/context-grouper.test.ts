import { describe, it, expect } from 'vitest'
import { groupByContext } from '../../../../src/adapters/deepl/context-grouper.js'

function text(key: string, value: string, extra: { context?: string; example?: string } = {}) {
  return { id: `common::${key}::::`, key, value, ...extra }
}

describe('groupByContext', () => {
  it('tier 1: unique context + example → individual requests', () => {
    const texts = [
      text('a', 'Hello', { context: 'Greeting', example: 'Welcome message' }),
      text('b', 'Bye', { context: 'Farewell', example: 'Goodbye message' }),
    ]
    const groups = groupByContext(texts)
    const tier1 = groups.filter((g) => g.tier === 1)
    expect(tier1).toHaveLength(2)
    expect(tier1[0]!.texts).toHaveLength(1)
    expect(tier1[1]!.texts).toHaveLength(1)
  })

  it('tier 2: shared context (no example) → grouped batch', () => {
    const texts = [
      text('a', 'Hello', { context: 'Nav section' }),
      text('b', 'About', { context: 'Nav section' }),
      text('c', 'Settings', { context: 'Nav section' }),
    ]
    const groups = groupByContext(texts)
    const tier2 = groups.filter((g) => g.tier === 2)
    expect(tier2).toHaveLength(1)
    expect(tier2[0]!.texts).toHaveLength(3)
    expect(tier2[0]!.context).toBe('Nav section')
  })

  it('tier 3: no context → large batch', () => {
    const texts = [text('a', 'Hello'), text('b', 'World')]
    const groups = groupByContext(texts)
    const tier3 = groups.filter((g) => g.tier === 3)
    expect(tier3).toHaveLength(1)
    expect(tier3[0]!.texts).toHaveLength(2)
    expect(tier3[0]!.context).toBeUndefined()
  })

  it('carries the entry id and key through each tier', () => {
    const texts = [
      text('a', 'Hello', { context: 'Greeting', example: 'Hi' }),
      text('b', 'Nav', { context: 'Navigation' }),
      text('c', 'Plain'),
    ]
    const grouped = groupByContext(texts).flatMap((g) => g.texts)
    expect(grouped.find((t) => t.key === 'a')!.id).toBe('common::a::::')
    expect(grouped.find((t) => t.key === 'b')!.id).toBe('common::b::::')
    expect(grouped.find((t) => t.key === 'c')!.id).toBe('common::c::::')
  })

  it('mixed tiers: all three tiers in one call', () => {
    const texts = [
      text('a', 'Hello', { context: 'Greeting', example: 'Hi' }),
      text('b', 'Nav', { context: 'Navigation' }),
      text('c', 'About', { context: 'Navigation' }),
      text('d', 'Plain'),
    ]
    const groups = groupByContext(texts)
    expect(groups.filter((g) => g.tier === 1)).toHaveLength(1)
    expect(groups.filter((g) => g.tier === 2)).toHaveLength(1)
    expect(groups.filter((g) => g.tier === 3)).toHaveLength(1)
  })
})
