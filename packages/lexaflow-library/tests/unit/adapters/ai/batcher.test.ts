import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { buildBatches } from '../../../../src/adapters/ai/batcher.js'
import type { AiRequestText } from '../../../../src/adapters/ai/batcher.js'
import { responseShape } from '../../../../src/adapters/ai/prompt.js'

function text(id: string, overrides: Partial<AiRequestText> = {}): AiRequestText {
  return { id, key: `key.${id}`, value: `Value ${id}`, ...overrides }
}

describe('buildBatches', () => {
  it('batches plural-shaped items apart from plain ones, each batch with one response shape', async () => {
    const plural = (id: string): AiRequestText => ({ id, key: id, value: `${id} file | ${id} files`, pipePluralForms: 2, pipePluralCategories: ['one', 'other'] })
    const plain = (id: string): AiRequestText => ({ id, key: id, value: `${id} text` })
    const batches = await buildBatches([plain('a'), plural('b'), plain('c'), plural('d'), plain('e')], { batchSize: 10, maxTokens: Number.MAX_SAFE_INTEGER })
    expect(batches.map(batch => batch.items.map(item => item.key))).toEqual([['a', 'c', 'e'], ['b', 'd']])
    expect(batches.map(batch => responseShape('translation', batch.items, 'de').plural)).toEqual([false, true])
  })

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

    expect(batches).toHaveLength(1)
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

  it('fills batches across contexts and keeps items of one context adjacent', async () => {
    const batches = await buildBatches([
      text('a', { context: 'Library loan' }),
      text('b', { context: 'Recipe step' }),
      text('c'),
      text('d', { context: 'Library loan' }),
      text('e', { context: 'Recipe step', example: 'Stir the soup' }),
      text('f', { context: 'Traffic light' }),
    ], { batchSize: 4, maxTokens: 1_000 })

    expect(batches.map(batch => batch.items.map(item => [[...batch.idMap.get(item.id)!].join(), item.context ?? null])))
      .toEqual([
        [['a', 'Library loan'], ['d', 'Library loan'], ['b', 'Recipe step'], ['e', 'Recipe step']],
        [['c', null], ['f', 'Traffic light']],
      ])
  })

  it('puts many single-context items into one request instead of one request each', async () => {
    const texts = Array.from({ length: 30 }, (_, index) => text(`t${index}`, { value: `Book ${index}`, context: `Shelf ${index}`, example: `Return book ${index}` }))
    const batches = await buildBatches(texts, { batchSize: 40, maxTokens: Number.MAX_SAFE_INTEGER })
    expect(batches).toHaveLength(1)
    expect(batches[0]!.items.map(item => item.context)).toEqual(texts.map(item => item.context))
  })

  it('splits at the token cap using the supplied counter', async () => {
    const batches = await buildBatches([text('a'), text('b')], {
      batchSize: 10,
      maxTokens: 2,
      countTokens: value => value.includes('"id"') ? 2 : 0,
    })

    expect(batches).toHaveLength(2)
  })

  it('enforces the real token cap for literal markers and Japanese text', async () => {
    const texts = [text('a', { value: 'Hello <|endoftext|>!' }), text('b', { value: 'こんにちは世界' })]
    const groups = async (maxTokens: number) => (await buildBatches(texts, { batchSize: 10, maxTokens }))
      .map(batch => batch.items.map(item => item.key))

    expect(await groups(37)).toEqual([['key.a', 'key.b']])
    expect(await groups(36)).toEqual([['key.a'], ['key.b']])
  })

  it('maps every short id back to all request ids', async () => {
    const requestIds = ['one', 'two', 'three']
    const batches = await buildBatches(requestIds.map(id => text(id)), { batchSize: 2, maxTokens: 1_000 })
    const roundTrip = batches.flatMap(batch => batch.items.flatMap(item => batch.idMap.get(item.id) ?? []))

    expect(roundTrip).toEqual(requestIds)
  })
})

it('measures each final id once, remeasuring only when a token limit changes it', async () => {
  const measured: string[] = []
  const batches = await buildBatches(['a', 'b', 'c', 'd'].map(id => text(id)), {
    batchSize: 3, maxTokens: 4, countTokens(serialized) {
      const item = z.object({ id: z.string(), key: z.string() }).parse(JSON.parse(serialized))
      measured.push(item.key + '/' + item.id)
      return Number(item.id)
    },
  })
  expect(batches.map(batch => batch.items.map(item => item.key))).toEqual([['key.a', 'key.b'], ['key.c', 'key.d']])
  expect(measured).toEqual(['key.a/1', 'key.b/2', 'key.c/3', 'key.c/1', 'key.d/2'])
})

it('keeps generated and authored plural instructions in separate batch items', async () => {
  const fields = { value: 'Count', pluralForm: 'few' } as const
  const batches = await buildBatches([text('authored', fields), text('generated', { ...fields, generated: true })], {
    batchSize: 10, maxTokens: 1000, countTokens: () => 1,
  })
  expect(batches[0]?.items.map(item => [item.key, item.generated])).toEqual([
    ['key.authored', undefined], ['key.generated', true],
  ])
})
