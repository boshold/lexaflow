import { afterEach, describe, expect, it, vi } from 'vitest'
import { reviewBatch } from '../../../../src/adapters/ai/review.js'
import type { ReviewBatchContext, ReviewItem } from '../../../../src/adapters/ai/review.js'

const loggerMocks = vi.hoisted(() => ({ debug: vi.fn(), warn: vi.fn() }))

vi.mock('../../../../src/utils/logger.js', () => ({ createLogger: () => loggerMocks }))

function item(id: string, source: string, translation: string): ReviewItem {
  return { item: { id, key: id, value: source }, translation }
}

function context(corrections: Array<{ id: string; text: string; reason: string; forms?: Array<{ category: 'zero' | 'one' | 'two' | 'few' | 'many' | 'other'; text: string }> }> = [], confirmedIds: string[] = []): ReviewBatchContext {
  return {
    locale: 'de',
    batchIndex: 1,
    batchCount: 2,
    interpolation: { prefix: '{{', suffix: '}}' },
    request: vi.fn().mockResolvedValue({ corrections, confirmedIds }),
    isStopError: () => false,
  }
}

afterEach(() => vi.clearAllMocks())

describe('reviewBatch', () => {
  it('applies verified corrections and repairs tag names', async () => {
    const result = await reviewBatch(context([{
      id: '1', text: 'Hallo <x id="1">Name</x>', reason: 'More natural',
    }]), [item('1', 'Hello <x id="1">name</x>', 'Guten Tag <x id="1">name</x>')])

    expect(result.corrections).toEqual(new Map([['1', 'Hallo <x id="1">name</x>']]))
  })

  it('drops invalid corrections and ignores unknown ids', async () => {
    const result = await reviewBatch(context([
      { id: '1', text: 'Hallo', reason: 'x'.repeat(220) },
      { id: 'unknown', text: 'Unbekannt', reason: 'Wrong id' },
    ]), [item('1', 'Hello <x id="1">name</x>', 'Hallo <x id="1">name</x>')])

    expect(result.corrections.size).toBe(0)
    expect(loggerMocks.debug).toHaveBeenCalledWith(expect.stringContaining('dropped review correction'))
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('unknown, duplicate or missing IDs'))
    expect(loggerMocks.debug.mock.calls[0]![0]).toContain('…; placeholder')
  })

  it('accepts a correction that repeats a placeholder in an added CLDR form', async () => {
    const source = '<x id="1">count</x> Auftrag | <x id="2">count</x> Aufträge'
    const text = '<x id="1">count</x> zamówienie | <x id="2">count</x> zamówienia | <x id="2">count</x> zamówień'
    const forms = [
      { category: 'many' as const, text: '<x id="2">count</x> zamówień' },
      { category: 'one' as const, text: '<x id="1">count</x> zamówienie' },
      { category: 'few' as const, text: '<x id="2">count</x> zamówienia' },
    ]
    const result = await reviewBatch(context([{ id: '1', text: '', forms, reason: 'Genitive plural' }]), [{
      item: { id: '1', key: 'orders', value: source, pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'] },
      translation: '<x id="1">count</x> zamówienie | <x id="2">count</x> zamówienia | <x id="2">count</x> zamówienia',
    }])

    expect(result.corrections).toEqual(new Map([['1', text]]))
  })

  it('accepts empty corrections', async () => {
    await expect(reviewBatch(context([], ['1']), [item('1', 'Hello', 'Hallo')])).resolves.toEqual({
      corrections: new Map(), warnings: [], dropped: 0, failed: false, confirmed: ['1'],
    })
  })

  it('warns when more than half the items change', async () => {
    const result = await reviewBatch(context([
      { id: '1', text: 'Eins!', reason: 'Better' },
      { id: '2', text: 'Zwei!', reason: 'Better' },
    ], ['3']), [item('1', 'One', 'Eins'), item('2', 'Two', 'Zwei'), item('3', 'Three', 'Drei')])

    expect(result.warnings).toEqual(['de: review changed 2 of 3 items'])
    expect(loggerMocks.warn).toHaveBeenCalledWith('de: review changed 2 of 3 items')
  })

  it('skips ordinary request failures but rethrows stop errors', async () => {
    const failure = new Error('unavailable')
    const skipped = context()
    skipped.request = vi.fn().mockRejectedValue(failure)
    await expect(reviewBatch(skipped, [item('1', 'One', 'Eins')])).resolves.toMatchObject({
      corrections: new Map(),
      warnings: ['de: review skipped for batch 1/2 (unavailable)'],
    })

    const stopped = { ...skipped, isStopError: (error: unknown) => error === failure }
    await expect(reviewBatch(stopped, [item('1', 'One', 'Eins')])).rejects.toBe(failure)
  })
})
