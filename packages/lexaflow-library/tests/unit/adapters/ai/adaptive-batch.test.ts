import { describe, expect, it } from 'vitest'
import { AdaptiveBatchSize, rechunk } from '../../../../src/adapters/ai/adaptive-batch.js'
import type { AiBatch } from '../../../../src/adapters/ai/batcher.js'

function batch(size: number, context?: string): AiBatch {
  const items = Array.from({ length: size }, (_, index) => ({ id: String(index + 1), key: `key${index}`, value: `Gabel ${index}`, ...(context !== undefined && { context }) }))
  return { items, idMap: new Map(items.map(item => [item.id, [`app::${item.key}`]])) }
}

describe('AdaptiveBatchSize', () => {
  it('halves after two batches in a row above 20 percent failures, down to 5', () => {
    const adaptive = new AdaptiveBatchSize(40)
    expect(adaptive.record(40, 9, 40)).toBeUndefined()
    expect(adaptive.record(40, 9, 40)).toBe(20)
    expect(adaptive.record(20, 20, 20)).toBeUndefined()
    expect(adaptive.record(20, 20, 20)).toBe(10)
    expect(adaptive.record(10, 10, 10)).toBeUndefined()
    expect(adaptive.record(10, 10, 10)).toBe(5)
    expect(adaptive.record(5, 5, 5)).toBeUndefined()
    expect(adaptive.record(5, 5, 5)).toBeUndefined()
    expect(adaptive.size).toBe(5)
    expect(adaptive.changes).toEqual([
      { afterBatch: 2, from: 40, to: 20 },
      { afterBatch: 4, from: 20, to: 10 },
      { afterBatch: 6, from: 10, to: 5 },
    ])
  })

  it('needs the failing batches in a row; exactly 20 percent is not failing', () => {
    const adaptive = new AdaptiveBatchSize(40)
    expect(adaptive.record(40, 20, 40)).toBeUndefined()
    expect(adaptive.record(40, 8, 40)).toBeUndefined()
    expect(adaptive.record(40, 40, 40)).toBeUndefined()
    expect(adaptive.size).toBe(40)
  })

  it('ignores batches built before the last change', () => {
    const adaptive = new AdaptiveBatchSize(40)
    adaptive.record(40, 40, 40)
    adaptive.record(40, 40, 40)
    expect(adaptive.record(40, 40, 40)).toBeUndefined()
    expect(adaptive.record(40, 40, 40)).toBeUndefined()
    expect(adaptive.size).toBe(20)
  })

  it('rounds odd sizes down and keeps the floor', () => {
    const adaptive = new AdaptiveBatchSize(7)
    adaptive.record(7, 7, 7)
    expect(adaptive.record(7, 7, 7)).toBe(5)
  })
})

describe('rechunk', () => {
  it('splits larger batches and keeps id maps and item context', () => {
    const chunks = rechunk([batch(25, 'Recipe step'), batch(3)], 10)
    expect(chunks.map(chunk => chunk.items.length)).toEqual([10, 10, 5, 3])
    expect(chunks[2]!.items[0]!.context).toBe('Recipe step')
    expect([...chunks[1]!.idMap.entries()][0]).toEqual(['11', ['app::key10']])
    expect(chunks[3]!.items[0]!.context).toBeUndefined()
  })
})
