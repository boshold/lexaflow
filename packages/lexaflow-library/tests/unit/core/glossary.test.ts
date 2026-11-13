import { describe, expect, it, vi } from 'vitest'
import { extractGlossaryTerms, suggestGlossary } from '../../../src/core/glossary.js'
import type { SuggestGlossaryContext } from '../../../src/core/glossary.js'
import type { AdapterEstimate, TranslateBatchRequest, TranslateBatchResult, TranslationAdapter } from '../../../src/types/adapter.js'
import type { TranslationEntry } from '../../../src/types/entry.js'

const SOURCE = [
  'Invoice',
  'Create invoice',
  'The invoice was sent to {name}.',
  'Delivery note',
  'Print the delivery note',
  'Customer account',
  'Save',
  'Save',
  'Unique label',
  '<b>Invoice</b> overview',
]

function entries(values: string[] = SOURCE): TranslationEntry[] {
  return values.map((value, index) => ({ key: `k${index}`, value, namespace: '' }))
}

function estimate(requests: number, cost: number | null): AdapterEstimate {
  return { requests, inputTokens: 100, outputTokens: 20, costUsd: cost, paidEquivalentUsd: cost, model: 'test/model', billing: 'paid' }
}

function mockAdapter(translate: (request: TranslateBatchRequest) => TranslateBatchResult = request => ({
  translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale}:${text.value}` })),
})): TranslationAdapter & { translateBatch: ReturnType<typeof vi.fn>; estimate: ReturnType<typeof vi.fn> } {
  return {
    name: 'mock',
    translateBatch: vi.fn(async (request: TranslateBatchRequest) => translate(request)),
    estimate: vi.fn(async (request: TranslateBatchRequest) => estimate(1, request.texts.length * 0.01)),
    checkStatus: vi.fn(async () => ({ available: true })),
    validateConfig: vi.fn(),
  }
}

function context(adapter: TranslationAdapter, overrides: Partial<SuggestGlossaryContext> = {}): SuggestGlossaryContext {
  return { sourceLocale: 'en', entries: entries(), glossary: {}, getAdapter: () => adapter, ...overrides }
}

describe('extractGlossaryTerms', () => {
  it('returns short labels that occur in at least two values, most frequent first', () => {
    expect(extractGlossaryTerms(SOURCE)).toEqual(['Invoice', 'Delivery note', 'Save'])
  })

  it('ignores values with placeholders or markup, long values and sentences', () => {
    expect(extractGlossaryTerms(['{count} items', '{count} items', 'Close the window now.', 'Close the window now.'])).toEqual([])
  })

  it('limits the number of terms', () => {
    expect(extractGlossaryTerms(SOURCE, 1)).toEqual(['Invoice'])
  })
})

describe('suggestGlossary', () => {
  it('translates extracted terms once per locale with context and an example', async () => {
    const adapter = mockAdapter()
    const result = await suggestGlossary(context(adapter), { locales: ['es', 'fr'] })

    expect(adapter.translateBatch).toHaveBeenCalledTimes(2)
    const request: TranslateBatchRequest = adapter.translateBatch.mock.calls[0]![0]
    expect(request).toMatchObject({ sourceLocale: 'en', targetLocale: 'es' })
    expect(request.texts[0]).toMatchObject({ value: 'Invoice', note: 'Used in: Create invoice', context: expect.stringContaining('Glossary term') })
    expect(request.texts.every(text => text.example === undefined)).toBe(true)
    expect(result.added).toEqual({
      es: { 'Delivery note': 'es:Delivery note', Invoice: 'es:Invoice', Save: 'es:Save' },
      fr: { 'Delivery note': 'fr:Delivery note', Invoice: 'fr:Invoice', Save: 'fr:Save' },
    })
    expect(result.pending).toBe(0)
  })

  it('takes the terms from another locale\'s glossary and passes its reviewed translation as a note', async () => {
    const adapter = mockAdapter()
    const glossary = { es: { Invoice: 'Factura', Warehouse: 'Almacén' } }
    const result = await suggestGlossary(context(adapter, { glossary }), { locales: ['fr'], fromGlossary: 'es' })

    expect(result.terms).toEqual(['Invoice', 'Warehouse'])
    const request: TranslateBatchRequest = adapter.translateBatch.mock.calls[0]![0]
    expect(request.texts.map(text => text.note)).toEqual(['Used in: Create invoice\nReviewed es translation: Factura', 'Reviewed es translation: Almacén'])
    expect(result.glossary.fr).toEqual({ Invoice: 'fr:Invoice', Warehouse: 'fr:Warehouse' })
  })

  it('keeps existing entries from the config and the output file and only adds missing terms', async () => {
    const adapter = mockAdapter()
    const result = await suggestGlossary(context(adapter, { glossary: { es: { invoice: 'factura (config)' } } }), {
      locales: ['es'],
      existing: { es: { Save: 'Guardar (file)' }, de: { Other: 'Andere' } },
    })

    const request: TranslateBatchRequest = adapter.translateBatch.mock.calls[0]![0]
    expect(request.texts.map(text => text.value)).toEqual(['Delivery note'])
    expect(result.added).toEqual({ es: { 'Delivery note': 'es:Delivery note' } })
    expect(result.glossary.es).toEqual({ 'Delivery note': 'es:Delivery note', Save: 'Guardar (file)', invoice: 'factura (config)' })
  })

  it('sends nothing when every term already exists', async () => {
    const getAdapter = vi.fn((): TranslationAdapter => mockAdapter())
    const result = await suggestGlossary(context(mockAdapter(), { getAdapter, glossary: { es: { Invoice: 'a', Save: 'b', 'Delivery note': 'c' } } }), { locales: ['es'] })
    expect(result.pending).toBe(0)
    expect(getAdapter).not.toHaveBeenCalled()
  })

  it('sends all terms of a locale in shared batches', async () => {
    const { buildBatches } = await import('../../../src/adapters/ai/batcher.js')
    const adapter = mockAdapter()
    await suggestGlossary(context(adapter), { locales: ['es'] })
    const request: TranslateBatchRequest = adapter.translateBatch.mock.calls[0]![0]
    const batches = await buildBatches(request.texts, { batchSize: 40, maxTokens: Number.MAX_SAFE_INTEGER, countTokens: () => 1 })
    expect(batches).toHaveLength(1)
  })

  it('--dry estimates and sends nothing', async () => {
    const adapter = mockAdapter()
    const result = await suggestGlossary(context(adapter), { locales: ['es', 'fr'], dry: true })

    expect(adapter.translateBatch).not.toHaveBeenCalled()
    expect(result.estimate?.total).toMatchObject({ requests: 2, paidEquivalentUsd: 0.06 })
    expect(result.pending).toBe(6)
    expect(result.added).toEqual({})
  })

  it('stops before sending when the estimate exceeds --max-cost, and passes the budget otherwise', async () => {
    const adapter = mockAdapter()
    const stopped = await suggestGlossary(context(adapter), { locales: ['es', 'fr'], maxCost: 0.05 })
    expect(stopped.stopped).toMatchObject({ reason: 'budget', message: 'Estimate $0.06 exceeds budget $0.05; nothing sent', pending: 6 })
    expect(adapter.translateBatch).not.toHaveBeenCalled()

    await suggestGlossary(context(adapter), { locales: ['es'], maxCost: 1 })
    expect(adapter.translateBatch.mock.calls[0]![0]).toMatchObject({ budget: { maxCostUsd: 1, spentUsd: 0 } })
  })

  it('stops when the adapter aborts and reports per-term errors', async () => {
    const adapter = mockAdapter(request => ({
      translations: [{ id: request.texts[0]!.id, translatedValue: 'uno' }],
      errors: [{ id: request.texts[1]!.id, error: 'invalid output' }],
      aborted: { reason: 'budget', message: 'Budget reached' },
    }))
    const result = await suggestGlossary(context(adapter), { locales: ['es', 'fr'] })

    expect(adapter.translateBatch).toHaveBeenCalledTimes(1)
    expect(result.added).toEqual({ es: { Invoice: 'uno' } })
    expect(result.errors).toEqual([{ locale: 'es', term: 'Delivery note', error: 'invalid output' }])
    expect(result.stopped).toEqual({ reason: 'budget', message: 'Budget reached', pending: 5 })
  })
})
