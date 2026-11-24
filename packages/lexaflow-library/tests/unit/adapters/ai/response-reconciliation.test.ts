import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import { reconcileRows } from '../../../../src/adapters/ai/response.js'
import type { ReviewRequest, TranslateBatchRequest } from '../../../../src/types/adapter.js'
import { scriptedModel, type ScriptedResponse } from './mock-model.js'
import { translationConfig } from '../../../support/config.js'

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }))
vi.mock('../../../../src/utils/logger.js', () => ({ createLogger: () => log }))
afterEach(() => vi.clearAllMocks())

const texts = [{ id: 'first', key: 'first', value: 'Open settings' }, { id: 'second', key: 'second', value: 'Close settings' }]
const request: TranslateBatchRequest = { sourceLocale: 'en', targetLocale: 'de', texts }
const reviewRequest: ReviewRequest = { ...request, texts: texts.map(item => ({ ...item, translation: item.id === 'first' ? 'Einstellungen öffnen' : 'Einstellungen schließen', flags: ['glossary: wording'] })) }

function fixture(responses: ScriptedResponse[], retries = 0, pipePluralCategories?: boolean) {
  const model = scriptedModel(responses)
  const adapter = new AiAdapter(AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'fixture', review: false }),
    translationConfig({ concurrency: 1, retries, failureMode: 'continue' }), { model, reviewModel: model, pipePlurals: true, pipePluralCategories })
  return { adapter, model }
}

describe('provider response identities', () => {
  it.each(['cldr', 'source'] as const)('keeps the omission rule in every %s prompt only with cldr categories, one stable prefix', async mode => {
    const { adapter, model } = fixture([{ json: { items: [{ id: '1', text: 'One file' }] } }, { json: { items: [{ id: '1', text: 'Ready' }] } }], 0, mode === 'cldr')
    const count = await adapter.translateBatch({ sourceLocale: 'de', targetLocale: 'en', texts: [{ id: 'count', key: 'count', value: '<x id="1">count</x> Datei',
      pluralForm: 'one', pluralFormIndex: 0, countVariables: ['count'], pluralProfile: { mode, locale: 'en', decimals: 'cldr', forms: 2, categories: ['one', 'other'], leadingZero: false } }] })
    expect(count.translations).toHaveLength(mode === 'cldr' ? 1 : 0)
    expect((await adapter.translateBatch({ sourceLocale: 'de', targetLocale: 'en', texts: [{ id: 'ready', key: 'ready', value: 'Bereit' }] })).translations)
      .toEqual([{ id: 'ready', translatedValue: 'Ready' }])
    const first = model.doGenerateCalls[0]?.prompt.find(message => message.role === 'system')?.content ?? ''
    const second = model.doGenerateCalls[1]?.prompt.find(message => message.role === 'system')?.content ?? ''
    expect(first.includes('only tag-omission exception')).toBe(mode === 'cldr')
    expect(second).toBe(first)
  })

  it('rejects duplicate input IDs before translation or review dispatch', async () => {
    const { adapter, model } = fixture([])
    await expect(adapter.translateBatch({ ...request, texts: [texts[0]!, texts[0]!] })).rejects.toThrow('duplicate IDs')
    await expect(adapter.review({ ...reviewRequest, texts: [reviewRequest.texts[0]!, reviewRequest.texts[0]!] })).rejects.toThrow('duplicate IDs')
    expect(model.doGenerateCalls).toHaveLength(0)
  })
  it('reports accepted, missing, refused and unknown IDs without overwriting duplicates', () => {
    const rows = reconcileRows(['1', '2', '3'], [{ id: '1', text: 'first' }, { id: '1', text: 'second' }, { id: '2', text: 'valid' }, { id: 'other', text: 'unknown' }])
    expect([...rows.accepted.keys()]).toEqual(['2'])
    expect(rows.missing).toEqual(['3'])
    expect([...rows.refused]).toEqual([['1', 'duplicate id in model output']])
    expect(rows.unknown).toEqual(['other'])
  })

  it('keeps an id refused after a third model row and reports each unknown id once', () => {
    const ids = ['unknown', '1', '', '1', '2', 'unknown', '1', '']
    const result = reconcileRows(['1', '2', '3'], ids.map((id, index) => ({ id, text: 'row ' + index })))
    expect([...result.accepted]).toEqual([['2', { id: '2', text: 'row 4' }]])
    expect([...result.refused]).toEqual([['1', 'duplicate id in model output']])
    expect(result.missing).toEqual(['3'])
    expect(result.unknown).toEqual(['unknown', ''])
  })

  it('withholds an ambiguous row while retaining an unrelated valid translation', async () => {
    const { adapter } = fixture([{ json: { items: [{ id: '1', text: 'Einstellungen öffnen' }, { id: '1', text: 'Einstellungen starten' }, { id: '2', text: 'Einstellungen schließen' }] } }])
    const result = await adapter.translateBatch(request)
    expect(result.translations).toEqual([{ id: 'second', translatedValue: 'Einstellungen schließen' }])
    expect(result.errors).toEqual([{ id: 'first', error: 'response: duplicate id in model output after 0 attempts' }])
  })

  it('reconciles retries instead of selecting the first duplicate', async () => {
    const { adapter, model } = fixture([
      { json: { items: [{ id: '2', text: 'Einstellungen schließen' }] } },
      { json: { items: [{ id: '1', text: 'Einstellungen öffnen' }, { id: '1', text: 'Einstellungen starten' }] } },
    ], 1)
    const result = await adapter.translateBatch(request)
    expect(result.translations).toEqual([{ id: 'second', translatedValue: 'Einstellungen schließen' }])
    expect(result.errors?.[0]).toMatchObject({ id: 'first', error: 'response: duplicate id in model output after 1 attempts' })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('reports unknown IDs in repairs before accepting the valid row without logging response data', async () => {
    const { adapter, model } = fixture([
      { json: { items: [] } },
      { json: { items: [{ id: '1', text: 'Einstellungen öffnen' }, { id: 'SECRET_ROW_ID', text: 'SECRET_RESPONSE_TEXT' }] } },
    ], 1)
    const result = await adapter.translateBatch({ ...request, texts: [texts[0]!] })
    expect(result.translations).toEqual([{ id: 'first', translatedValue: 'Einstellungen öffnen' }])
    expect(result.errors ?? []).toEqual([])
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(log.warn.mock.calls).toEqual([['Ignored model output with an unknown id']])
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('SECRET_')
  })

  it.each(['length', 'content-filter', 'error', 'tool-calls', 'interrupted'] as const)('refuses complete-looking JSON with finish reason %s', async finishReason => {
    const { adapter } = fixture([{ json: { items: [{ id: '1', text: 'Einstellungen öffnen' }] }, finishReason }])
    const result = await adapter.translateBatch({ ...request, texts: [texts[0]!] })
    expect(result.translations).toEqual([])
    expect(result.errors).toHaveLength(1)
  })

  it.each([
    { confirmedIds: ['1'], corrections: [] },
    { confirmedIds: ['1', '1'], corrections: [] },
    { confirmedIds: ['1'], corrections: [{ id: '1', text: 'Einstellungen aufrufen', reason: 'Improve' }] },
    { confirmedIds: [], corrections: [{ id: '1', text: 'Einstellungen aufrufen', reason: 'First' }, { id: '1', text: 'Einstellungen anzeigen', reason: 'Second' }] },
  ])('never confirms omitted or ambiguous review rows: %j', async json => {
    const { adapter } = fixture([{ json }])
    const result = await adapter.review(reviewRequest)
    expect(result.confirmedIds).not.toContain('second')
    expect(result.corrections).toEqual([])
    if (json.confirmedIds.length === 1 && json.corrections.length === 0) {
      expect(result.confirmedIds).toEqual(['first'])
      expect(result.dropped).toBe(1)
    } else {
      expect(result.confirmedIds).toEqual([])
      expect(result.dropped).toBe(2)
    }
  })

  it('keeps explicit valid review siblings while refusing duplicate corrections', async () => {
    const { adapter } = fixture([{ json: { confirmedIds: ['2'], corrections: [{ id: '1', text: 'Einstellungen aufrufen', reason: 'First' }, { id: '1', text: 'Einstellungen anzeigen', reason: 'Second' }] } }])
    expect(await adapter.review(reviewRequest)).toMatchObject({ corrections: [], confirmedIds: ['second'], dropped: 1, failed: 0 })
  })

  it.each([{ corrections: [] }, { corrections: [{ id: '1', text: '', reason: 'Invalid blank' }] }])('counts every refused original ID after canonical review dedupe: %j', async ({ corrections }) => {
    const { adapter, model } = fixture([{ json: { confirmedIds: [], corrections } }])
    const result = await adapter.review({ ...reviewRequest, texts: reviewRequest.texts.map(text => ({ ...text, value: 'Open settings', translation: 'Einstellungen öffnen' })) })
    expect(result).toMatchObject({ corrections: [], confirmedIds: [], dropped: 2, failed: 0 })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('does not treat an old corrections-only payload as unchanged confirmation', async () => {
    const { adapter } = fixture([{ json: { corrections: [] } }])
    expect(await adapter.review(reviewRequest)).toMatchObject({ corrections: [], confirmedIds: [], failed: 2 })
  })

  it('requires terminal success for unchanged review confirmations', async () => {
    const { adapter } = fixture([{ json: { confirmedIds: ['1', '2'], corrections: [] }, finishReason: 'length' }])
    expect(await adapter.review(reviewRequest)).toMatchObject({ corrections: [], confirmedIds: [], failed: 2 })
  })
})
