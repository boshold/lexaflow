import { describe, expect, it, vi } from 'vitest'
import { ConfigError } from '../../../src/core/errors.js'
import { getErrorUsage, withUsage } from '../../../src/core/usage.js'
import { extractGlossaryTerms, suggestGlossary } from '../../../src/core/glossary.js'
import type { SuggestGlossaryContext } from '../../../src/core/glossary.js'
import type { AdapterEstimate, TranslateBatchRequest, TranslateBatchResult, TranslationAdapter } from '../../../src/types/adapter.js'
import type { TranslationEntry } from '../../../src/types/entry.js'
import { AiAdapter } from '../../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../../src/adapters/ai/schema.js'
import { scriptedModel } from '../adapters/ai/mock-model.js'
import { translationConfig } from '../../support/config.js'
import { testEntry } from '../../support/entry.js'

const SOURCE = [
  'Invoice',
  'Create invoice',
  'The invoice was sent to {name}.',
  'Packing slip',
  'Print the packing slip',
  'Customer account',
  'Save',
  'Save',
  'Unique label',
  '<b>Invoice</b> overview',
]

function entries(values: string[] = SOURCE): TranslationEntry[] {
  return values.map((value, index) => testEntry({ key: `k${index}`, value, namespace: '' }))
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
    expect(extractGlossaryTerms(SOURCE)).toEqual(['Invoice', 'Packing slip', 'Save'])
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
      es: { 'Packing slip': 'es:Packing slip', Invoice: 'es:Invoice', Save: 'es:Save' },
      fr: { 'Packing slip': 'fr:Packing slip', Invoice: 'fr:Invoice', Save: 'fr:Save' },
    })
    expect(result.pending).toBe(0)
  })

  it('takes the terms from another locale\'s glossary and passes its reviewed translation as a note', async () => {
    const adapter = mockAdapter()
    const glossary = { es: { Invoice: 'Factura', Warehouse: 'Almacén' } }
    const result = await suggestGlossary(context(adapter, { glossary }), { locales: ['fr'], fromGlossary: 'es' })

    expect(result.terms).toEqual(['Invoice', 'Warehouse'])
    const request: TranslateBatchRequest = adapter.translateBatch.mock.calls[0]![0]
    expect(request.texts.map(text => text.note)).toEqual([
      'Used in: Create invoice\nMeaning (es translation; do not copy it unless it is a proper noun): Factura',
      'Meaning (es translation; do not copy it unless it is a proper noun): Almacén',
    ])
    expect(result.glossary.fr).toEqual({ Invoice: 'fr:Invoice', Warehouse: 'fr:Warehouse' })
    expect(result.warnings).toEqual([])
  })

  describe('reference modes', () => {
    const glossary = { es: { Kran: 'Grúa', Gabel: 'Horquilla' }, en: { Kran: 'Crane', Gabel: 'Fork' } }
    const german = entries(['Kran', 'Kran bestellen', 'Gabel'])
    async function notes(referenceMode: 'hint' | 'pivot' | 'none' | undefined, withEnglish = true) {
      const adapter = mockAdapter()
      await suggestGlossary(
        context(adapter, { sourceLocale: 'de', entries: german, glossary: withEnglish ? glossary : { es: glossary.es } }),
        { locales: ['tr'], fromGlossary: 'es', ...(referenceMode && { referenceMode }) },
      )
      const request: TranslateBatchRequest = adapter.translateBatch.mock.calls[0]![0]
      return request.texts.map(text => text.note)
    }
    const meaning = (value: string) => `Meaning (es translation; do not copy it unless it is a proper noun): ${value}`

    it('pivot adds the English entry and is the default with an en glossary', async () => {
      const expected = [`${meaning('Horquilla')}\nEnglish: Fork`, `Used in: Kran bestellen\n${meaning('Grúa')}\nEnglish: Crane`]
      expect(await notes('pivot')).toEqual(expected)
      expect(await notes(undefined)).toEqual(expected)
    })

    it('hint sends the meaning only and is the default without an en glossary', async () => {
      const expected = [meaning('Horquilla'), `Used in: Kran bestellen\n${meaning('Grúa')}`]
      expect(await notes('hint')).toEqual(expected)
      expect(await notes(undefined, false)).toEqual(expected)
    })

    it('none sends no reference', async () => {
      expect(await notes('none')).toEqual([undefined, 'Used in: Kran bestellen'])
    })
  })

  it('warns about a locale of another language family that copies the reference', async () => {
    const reference: Record<string, string> = { Kran: 'Grúa', Gabel: 'Horquilla', Lexaflow: 'Lexaflow' }
    const copying = mockAdapter(request => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: reference[text.value] ?? text.value })),
    }))
    const result = await suggestGlossary(
      context(copying, { sourceLocale: 'de', entries: entries(['Kran', 'Gabel', 'Lexaflow']), glossary: { es: reference } }),
      { locales: ['tr', 'pt'], fromGlossary: 'es' },
    )
    expect(result.added.tr).toEqual({ Gabel: 'Horquilla', Kran: 'Grúa', Lexaflow: 'Lexaflow' })
    expect(result.warnings).toEqual(['tr: most suggestions equal the es reference; review them, or suggest again with reference mode none'])
  })

  it('keeps existing entries from the config and the output file and only adds missing terms', async () => {
    const adapter = mockAdapter()
    const result = await suggestGlossary(context(adapter, { glossary: { es: { invoice: 'factura (config)' } } }), {
      locales: ['es'],
      existing: { es: { Save: 'Guardar (file)' }, de: { Other: 'Andere' } },
    })

    const request: TranslateBatchRequest = adapter.translateBatch.mock.calls[0]![0]
    expect(request.texts.map(text => text.value)).toEqual(['Packing slip'])
    expect(result.added).toEqual({ es: { 'Packing slip': 'es:Packing slip' } })
    expect(result.glossary.es).toEqual({ 'Packing slip': 'es:Packing slip', Save: 'Guardar (file)', invoice: 'factura (config)' })
  })

  it('sends nothing when every term already exists', async () => {
    const getAdapter = vi.fn((): TranslationAdapter => mockAdapter())
    const result = await suggestGlossary(context(mockAdapter(), { getAdapter, glossary: { es: { Invoice: 'a', Save: 'b', 'Packing slip': 'c' } } }), { locales: ['es'] })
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

  it('retains previous locale and thrown usage without changing fatal error identity', async () => {
    const failure = new ConfigError('Fatal provider configuration')
    const adapter = mockAdapter(request => {
      if (request.targetLocale === 'fr') throw withUsage(failure, { ...estimate(1, null), inputTokens: null })
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Translated' })), usage: estimate(1, 0.1) }
    })
    const error: unknown = await suggestGlossary(context(adapter), { locales: ['es', 'fr'] }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ConfigError)
    expect(getErrorUsage(error)).toMatchObject({ requests: 2, inputTokens: null, costUsd: null })
    expect(getErrorUsage(failure)).toBeUndefined()
    expect(adapter.translateBatch).toHaveBeenCalledTimes(2)
  })

  it('stops paid admission after a locale reports unknown spend', async () => {
    const adapter = mockAdapter(request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Translated' })), usage: { ...estimate(1, null), inputTokens: null } }))
    const result = await suggestGlossary(context(adapter), { locales: ['es', 'fr'], maxCost: 1 })
    expect(adapter.translateBatch).toHaveBeenCalledTimes(1)
    expect(result.usage?.total).toMatchObject({ requests: 1, inputTokens: null, costUsd: null })
    expect(result.stopped?.reason).toBe('budget')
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
    expect(result.errors).toEqual([{ locale: 'es', term: 'Packing slip', error: 'invalid output' }])
    expect(result.stopped).toEqual({ reason: 'budget', message: 'Budget reached', pending: 5 })
  })

  it('sends the note of a suggested term with its request', async () => {
    const model = scriptedModel([{ json: { items: [{ id: '1', text: 'Rechnungsblatt' }] } }])
    const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false, termNotes: { Invoice: 'a bill for payment, never a list of goods' } })
    const adapter = new AiAdapter(ai, translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model })
    await suggestGlossary(context(adapter, { entries: entries(['Invoice', 'Create invoice']) }), { locales: ['de'], maxTerms: 1 })
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain('a bill for payment, never a list of goods')
  })
})

