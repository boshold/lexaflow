import { describe, expect, it } from 'vitest'
import { buildBatches } from '../../../../src/adapters/ai/batcher.js'
import type { AiRequestText } from '../../../../src/adapters/ai/batcher.js'

function text(id: string, overrides: Partial<AiRequestText> = {}): AiRequestText {
  return { id, key: `key.${id}`, value: `Value ${id}`, ...overrides }
}

describe('buildBatches', () => {
  it('deduplicates identical content and fans results out', async () => {
    const batches = await buildBatches([
      text('request-a', { key: 'first', value: 'Save', context: 'Button', example: 'Primary action', note: 'Action' }),
      text('request-b', { key: 'second', value: 'Save', context: 'Button', example: 'Primary action', note: 'Action' }),
    ], { batchSize: 10, maxTokens: 1_000 })

    expect(batches).toHaveLength(1)
    expect(batches[0]!.items).toEqual([expect.objectContaining({ id: '1', key: 'first', value: 'Save' })])
    expect(batches[0]!.idMap.get('1')).toEqual(['request-a', 'request-b'])
  })

  it('does not deduplicate differing examples', async () => {
    const batches = await buildBatches([
      text('request-a', { value: 'Save', context: 'Button', example: 'Primary action' }),
      text('request-b', { value: 'Save', context: 'Button', example: 'Secondary action' }),
    ], { batchSize: 10, maxTokens: 1_000 })

    expect(batches).toHaveLength(2)
    expect(batches.flatMap(batch => batch.items.map(item => item.example)))
      .toEqual(['Primary action', 'Secondary action'])
  })

  it('does not deduplicate when identity metadata differs', async () => {
    const batches = await buildBatches([
      text('a', { value: 'Item', context: 'Cart', pluralForm: 'one', contextVariant: 'male' }),
      text('b', { value: 'Item', context: 'Cart', pluralForm: 'other', contextVariant: 'male' }),
      text('c', { value: 'Item', context: 'Cart', pluralForm: 'one', contextVariant: 'female' }),
      text('d', { value: 'Item', context: 'Cart', pluralForm: 'one', contextVariant: 'male', maxLength: 4 }),
    ], { batchSize: 10, maxTokens: 1_000 })

    expect(batches[0]!.items).toHaveLength(4)
  })

  it('splits at batch size and resets short ids', async () => {
    const batches = await buildBatches([text('a'), text('b'), text('c')], { batchSize: 2, maxTokens: 1_000 })

    expect(batches.map(batch => batch.items.map(item => item.id))).toEqual([['1', '2'], ['1']])
    expect(batches.map(batch => [...batch.idMap.values()])).toEqual([[['a'], ['b']], [['c']]])
  })

  it('keeps context groups in separate batches', async () => {
    const batches = await buildBatches([
      text('a', { context: 'Navigation' }),
      text('b', { context: 'Navigation' }),
      text('c', { context: 'Checkout' }),
    ], { batchSize: 10, maxTokens: 1_000 })

    expect(batches.map(batch => ({ context: batch.context, ids: [...batch.idMap.values()].flat() })))
      .toEqual([
        { context: 'Navigation', ids: ['a', 'b'] },
        { context: 'Checkout', ids: ['c'] },
      ])
  })

  it('splits at the token cap using the supplied counter', async () => {
    const batches = await buildBatches([text('a'), text('b')], {
      batchSize: 10,
      maxTokens: 2,
      countTokens: value => value.includes('"id"') ? 2 : 0,
    })

    expect(batches).toHaveLength(2)
  })

  it('maps every short id back to all request ids', async () => {
    const requestIds = ['one', 'two', 'three']
    const batches = await buildBatches(requestIds.map(id => text(id)), { batchSize: 2, maxTokens: 1_000 })
    const roundTrip = batches.flatMap(batch => batch.items.flatMap(item => batch.idMap.get(item.id) ?? []))

    expect(roundTrip).toEqual(requestIds)
  })
})
