import { describe, it, expect } from 'vitest'
import { createBatches } from '../../../../src/adapters/deepl/batcher.js'
import type { GroupedText } from '../../../../src/adapters/shared/context-grouper.js'

function grouped(count: number): GroupedText[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `common::key.${i}::::`,
    key: `key.${i}`,
    value: `Value ${i}`,
  }))
}

describe('createBatches', () => {
  it('≤50 texts pass through as single batch', () => {
    const batches = createBatches(grouped(30))
    expect(batches).toHaveLength(1)
    expect(batches[0]!.texts).toHaveLength(30)
  })

  it('>50 texts split into multiple batches', () => {
    const batches = createBatches(grouped(120))
    expect(batches.length).toBeGreaterThan(1)
    for (const batch of batches) {
      expect(batch.texts.length).toBeLessThanOrEqual(50)
    }
    const total = batches.reduce((sum, b) => sum + b.texts.length, 0)
    expect(total).toBe(120)
  })

  it('respects a configured batchSize below the hard cap', () => {
    const batches = createBatches(grouped(30), undefined, 10)
    expect(batches).toHaveLength(3)
    for (const batch of batches) {
      expect(batch.texts.length).toBeLessThanOrEqual(10)
    }
  })

  it('caps batchSize at 50 even when configured higher', () => {
    const batches = createBatches(grouped(120), undefined, 1000)
    for (const batch of batches) {
      expect(batch.texts.length).toBeLessThanOrEqual(50)
    }
    expect(batches.length).toBeGreaterThan(1)
  })

  it('large text exceeding 128KiB handled as single-text batch', () => {
    const largeValue = 'x'.repeat(130 * 1024) // > 128 KiB
    const texts: GroupedText[] = [
      { id: 'common::small::::', key: 'small', value: 'hello' },
      { id: 'common::large::::', key: 'large', value: largeValue },
      { id: 'common::small2::::', key: 'small2', value: 'world' },
    ]
    const batches = createBatches(texts)
    // The large text should be in its own batch
    const largeBatch = batches.find((b) => b.texts.some((t) => t.key === 'large'))
    expect(largeBatch!.texts).toHaveLength(1)
  })

  it('preserves context on batches', () => {
    const batches = createBatches(grouped(5), 'Navigation section')
    expect(batches[0]!.context).toBe('Navigation section')
  })

  it('returns empty array for empty input', () => {
    expect(createBatches([])).toEqual([])
  })
})
