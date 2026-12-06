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
  it('isolates distinct sources that share a translation and rejects IDs outside each request', async () => {
    const shared = 'Die Datei darf geöffnet werden.'
    const items = [
      item('first', 'The file can be opened.', shared),
      item('second', 'The file cannot be opened.', shared),
      item('third', 'The file is available.', 'Die Datei ist verfügbar.'),
      item('repeat', 'The file can be opened.', shared),
    ]
    const request = vi.fn<ReviewBatchContext['request']>()
      .mockResolvedValueOnce({
        confirmedIds: ['first', 'third', 'repeat'],
        corrections: [{ id: 'second', text: 'Unpassender Vorschlag.', reason: 'Wrong batch' }],
      })
      .mockResolvedValueOnce({
        confirmedIds: [],
        corrections: [{ id: 'second', text: 'Die Datei darf nicht geöffnet werden.', reason: 'Preserve the restriction' }],
      })
    const reviewed = await reviewBatch({ ...context(), separateDistinctSources: true, request }, items)
    expect(request.mock.calls.map(([items]) => items.map(({ item }) => item.id))).toEqual([
      ['first', 'third', 'repeat'],
      ['second'],
    ])
    expect(reviewed.confirmed).toEqual(['first', 'third', 'repeat'])
    expect([...reviewed.corrections]).toEqual([['second', 'Die Datei darf nicht geöffnet werden.']])
    expect(reviewed.warnings).toEqual(['de: review response has unknown, duplicate or missing IDs'])
  })

  it('keeps earlier corrections and stops issuing requests on an admission stop', async () => {
    const stop = new Error('Review budget reached')
    const request = vi.fn<ReviewBatchContext['request']>()
      .mockResolvedValueOnce({
        corrections: [{ id: 'first', text: 'Öffnen Sie die Datei.', reason: 'Formal voice' }],
        confirmedIds: [],
      })
      .mockRejectedValueOnce(stop)
    const inputs = [
      item('first', 'Open the file.', 'Datei öffnen.'),
      item('second', 'Close the file.', 'Datei öffnen.'),
      item('third', 'Save the file.', 'Datei öffnen.'),
    ]
    const reviewed = await reviewBatch({
      ...context(),
      separateDistinctSources: true,
      request,
      isStopError: error => error === stop,
    }, inputs)
    expect(reviewed.interrupted?.error).toBe(stop)
    expect([...reviewed.corrections]).toEqual([['first', 'Öffnen Sie die Datei.']])
    expect(request).toHaveBeenCalledTimes(2)
  })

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

  it('checks an exact numeric boundary before accepting or writing a correction', async () => {
    const ctx = context()
    const text = item('1', 'At least five tickets are required.', 'Mehr als fünf Karten sind erforderlich.')
    const check = { id: '1', reason: 'numeric-boundary' as const, example: 'Exactly five tickets qualify.', sourceTrue: true, translationTrue: false }
    const review = (response: Awaited<ReturnType<ReviewBatchContext['request']>>) =>
      reviewBatch({ ...ctx, sourceLocale: 'en', request: async () => response }, [text])
    const conflict = [{ id: '1', reason: 'numeric-boundary' }]
    expect((await review({ checks: [check], corrections: [], confirmedIds: [] })).unresolved).toEqual(conflict)
    expect((await review({ checks: [check], corrections: [], confirmedIds: ['1'] })).unresolved).toEqual(conflict)
    expect((await review({ confirmedIds: ['1'], corrections: [] })).unresolved).toEqual(conflict)
    expect((await review({ checks: [check], confirmedIds: [], corrections: [{ id: '1', text: text.translation, reason: 'Unchanged' }] })).unresolved).toEqual(conflict)
    expect((await review({ checks: [check, check], confirmedIds: ['1'], corrections: [] })).unresolved).toEqual(conflict)
    expect((await review({ checks: [check], corrections: [{ id: '1', text: 'Mindestens fünf Karten sind erforderlich.', reason: 'Includes five' }], confirmedIds: [] })).corrections.get('1')).toBe('Mindestens fünf Karten sind erforderlich.')
  })

  it('rechecks a deterministic contradiction once and writes only a verified correction', async () => {
    const text = item('1', 'Submit before 18:30.', '18:30までに提出してください。')
    const fixed = '18:30より前に提出してください。'
    const check = { id: '1', reason: 'deadline' as const, example: '18:30 qualifies.', sourceTrue: false, translationTrue: true }
    for (const correction of [fixed, text.translation]) {
      const result = vi.fn<ReviewBatchContext['request']>().mockResolvedValueOnce({ checks: [check], confirmedIds: ['1'], corrections: [] })
        .mockResolvedValueOnce({ checks: [check], confirmedIds: [], corrections: [{ id: '1', text: correction, reason: 'deadline' }] })
      const out = await reviewBatch({ ...context(), locale: 'ja', sourceLocale: 'en', request: result, retryUnresolved: true }, [text])
      expect(result).toHaveBeenCalledTimes(2)
      expect(result.mock.calls[1]?.[0][0]?.flags?.[0]).toContain('deadline')
      if (correction === fixed) expect(out.corrections.get('1')).toBe(fixed)
      else expect(out.unresolved).toEqual([{ id: '1', reason: 'deadline' }])
    }
  })

  it('requests the original facet once when the reviewer checked another condition', async () => {
    const text = item('1', 'After two minutes without a signal, the device does not restart.', 'Ohne Signal startet das Gerät nach zwei Minuten nicht neu.')
    const check = { id: '1', reason: 'negation' as const, example: 'The device restarts.', sourceTrue: false, translationTrue: false }
    const wrong = { ...check, reason: 'numeric-boundary' as const, example: 'Two minutes elapsed.' }
    for (const final of [check, wrong]) {
      const request = vi.fn<ReviewBatchContext['request']>()
        .mockResolvedValueOnce({ checks: [wrong], confirmedIds: ['1'], corrections: [] })
        .mockResolvedValueOnce({ checks: [final], confirmedIds: ['1'], corrections: [] })
      const result = await reviewBatch({ ...context(), sourceLocale: 'en', request, retryUnresolved: true }, [text])
      expect(request).toHaveBeenCalledTimes(2)
      expect(result.confirmed).toEqual(final === check ? ['1'] : [])
      expect(result.unresolved).toEqual(final === check ? undefined : [{ id: '1', reason: 'negation' }])
    }
  })

  it('retries conflicting decisions without using the conflicting proposal', async () => {
    const text = item('1', 'Only the owner may delete the folder.', 'Nur der Eigentümer darf den Ordner löschen.')
    const check = { id: '1', reason: 'permission' as const, example: 'A guest may delete the folder.', sourceTrue: false, translationTrue: false }
    const first = { checks: [check], confirmedIds: ['1'], corrections: [{ id: '1', text: 'Auch Gäste dürfen löschen.', reason: 'Expand access' }] }
    const request = vi.fn<ReviewBatchContext['request']>().mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ checks: [check], confirmedIds: ['1'], corrections: [] })
    const result = await reviewBatch({ ...context(), sourceLocale: 'en', request, retryUnresolved: true }, [text])
    expect(request).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ confirmed: ['1'], corrections: new Map() })
    expect(result.unresolved).toBeUndefined()
  })

  it('accepts a matching explicit counterexample for a correct permission without repeating its ID', async () => {
    const ctx = context()
    const reviewed = await reviewBatch({ ...ctx, sourceLocale: 'en', request: async () => ({
      checks: [{ id: '1', reason: 'permission', example: 'Guests can rename the folder.', sourceTrue: false, translationTrue: false }],
      corrections: [], confirmedIds: [],
    }) }, [item('1', 'Only the owner may rename the folder.', 'Nur der Eigentümer darf den Ordner umbenennen.')])
    expect(reviewed.confirmed).toEqual(['1'])
    expect(reviewed.unresolved).toBeUndefined()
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
