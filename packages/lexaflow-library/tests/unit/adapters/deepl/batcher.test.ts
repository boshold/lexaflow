import { describe, it, expect } from 'vitest'
import { createBatches } from '../../../../src/adapters/deepl/batcher.js'

describe('createBatches', () => {
  it('≤50 texts pass through as single batch', () => {
    const texts = Array.from({ length: 30 }, (_, i) => ({
      key: `key.${i}`,
      value: `Value ${i}`,
    }))
    const batches = createBatches(texts)
    expect(batches).toHaveLength(1)
    expect(batches[0]!.texts).toHaveLength(30)
  })

  it('>50 texts split into multiple batches', () => {
    const texts = Array.from({ length: 120 }, (_, i) => ({
      key: `key.${i}`,
      value: `Value ${i}`,
    }))
    const batches = createBatches(texts)
    expect(batches.length).toBeGreaterThan(1)
    for (const batch of batches) {
      expect(batch.texts.length).toBeLessThanOrEqual(50)
    }
    const total = batches.reduce((sum, b) => sum + b.texts.length, 0)
    expect(total).toBe(120)
  })

  it('large text exceeding 128KiB handled as single-text batch', () => {
    const largeValue = 'x'.repeat(130 * 1024) // > 128 KiB
    const texts = [
      { key: 'small', value: 'hello' },
      { key: 'large', value: largeValue },
      { key: 'small2', value: 'world' },
    ]
    const batches = createBatches(texts)
    // The large text should be in its own batch
    const largeBatch = batches.find((b) => b.texts.some((t) => t.key === 'large'))
    expect(largeBatch!.texts).toHaveLength(1)
  })

  it('preserves context on batches', () => {
    const texts = Array.from({ length: 5 }, (_, i) => ({
      key: `key.${i}`,
      value: `Value ${i}`,
    }))
    const batches = createBatches(texts, 'Navigation section')
    expect(batches[0]!.context).toBe('Navigation section')
  })

  it('returns empty array for empty input', () => {
    expect(createBatches([])).toEqual([])
  })
})
