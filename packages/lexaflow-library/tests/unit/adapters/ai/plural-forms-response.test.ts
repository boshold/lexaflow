import { describe, expect, it, vi } from 'vitest'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import type { PluralForm } from '../../../../src/types/entry.js'
import { scriptedModel } from './mock-model.js'
import type { ScriptedResponse } from './mock-model.js'
import { translationConfig } from '../../../support/config.js'

vi.mock('../../../../src/utils/logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }) }))

type Form = [PluralForm, string]

const forms = (...entries: Form[]): ScriptedResponse => ({
  json: { items: [{ id: '1', text: '', forms: entries.map(([category, text]) => ({ category, text })) }] },
})

function adapter(responses: ScriptedResponse[], retries = 1) {
  const model = scriptedModel(responses)
  const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false })
  return {
    model,
    adapter: new AiAdapter(ai, translationConfig({ concurrency: 1, retries, failureMode: 'continue' }), { model, reviewModel: model, pipePlurals: true, pipePluralCategories: true, interpolation: { prefix: '{', suffix: '}' } }),
  }
}

function translate(target: ReturnType<typeof adapter>['adapter'], locale: string, categories: PluralForm[], value = '<x id="1">count</x> Datei | <x id="1">count</x> Dateien', countMessage = false) {
  return target.translateBatch({
    sourceLocale: 'de',
    targetLocale: locale,
    texts: [{ id: 'app::files', key: 'files', value, pipePluralForms: categories.length, pipePluralCategories: categories, ...(countMessage && { countMessage }) }],
  })
}

describe('plural forms keyed by category', () => {
  const c = '<x id="1">count</x>'
  it('accepts the explicit count-review collapse when overrides omit other', async () => {
    const { adapter: target, model } = adapter([{ json: { confirmedIds: [], corrections: [{ id: '1', text: '',
      forms: [{ category: 'other', text: `Suma: ${c}` }], reason: 'Use the glossary' }] } }])
    expect(await target.review({ sourceLocale: 'en', targetLocale: 'pl', targetPluralForms: ['one', 'few', 'many'],
      texts: [{ id: '["common",["total"]]', key: 'total', value: `Total: ${c}`, translation: `Razem: ${c}`,
        flags: ['glossary: use Suma'], countMessage: true, pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'] }] }))
      .toMatchObject({ corrections: [{ id: '["common",["total"]]', translatedValue: `Suma: ${c}` }], confirmedIds: [], dropped: 0, failed: 0 })
    expect(model.doGenerateCalls).toHaveLength(1)
  })
  it.each<[string, PluralForm[], Form[], string]>([
    ['en', ['one', 'other'], [['other', `${c} files`], ['one', `${c} file`]], `${c} file | ${c} files`],
    ['cs', ['one', 'few', 'other'], [['few', `${c} soubory`], ['other', `${c} souborů`], ['one', `${c} soubor`]], `${c} soubor | ${c} soubory | ${c} souborů`],
    ['ar', ['zero', 'one', 'two', 'few', 'many', 'other'], [['many', `${c} f5`], ['two', `${c} f3`], ['other', `${c} f6`], ['zero', `${c} f1`], ['few', `${c} f4`], ['one', `${c} f2`]], `${c} f1 | ${c} f2 | ${c} f3 | ${c} f4 | ${c} f5 | ${c} f6`],
  ])('joins the forms for %s in the category order, whatever order they arrive in', async (locale, categories, entries, expected) => {
    const { adapter: target, model } = adapter([forms(...entries)])

    const result = await translate(target, locale, categories)

    expect(result.translations).toEqual([{ id: 'app::files', translatedValue: expected }])
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it.each<[string, Form[], string]>([
    ['a missing category', [['one', '<x id="1">count</x> soubor'], ['few', '<x id="1">count</x> soubory']], 'category other missing'],
    ['a duplicate category', [['one', '<x id="1">count</x> soubor'], ['few', '<x id="1">count</x> soubory'], ['few', '<x id="1">count</x> soubory'], ['other', '<x id="1">count</x> souborů']], 'category few twice'],
    ['a category of another language without a listed one', [['one', '<x id="1">count</x> soubor'], ['many', '<x id="1">count</x> souboru'], ['other', '<x id="1">count</x> souborů']], 'category many is not a category of the target language'],
    ['an empty form', [['one', '<x id="1">count</x> soubor'], ['few', ' '], ['other', '<x id="1">count</x> souborů']], 'a form is empty'],
    ['a piped form', [['one', '<x id="1">count</x> soubor | <x id="1">count</x> soubory'], ['few', '<x id="1">count</x> soubory'], ['other', '<x id="1">count</x> souborů']], 'a form contains "|"'],
    ['no forms list', [], 'no forms list'],
  ])('fails verify and retries for %s', async (_case, entries, problem) => {
    const full: Form[] = [['one', '<x id="1">count</x> soubor'], ['few', '<x id="1">count</x> soubory'], ['other', '<x id="1">count</x> souborů']]
    const { adapter: target, model } = adapter([forms(...entries), forms(...full)])

    const result = await translate(target, 'cs', ['one', 'few', 'other'])

    expect(result.translations).toEqual([{ id: 'app::files', translatedValue: '<x id="1">count</x> soubor | <x id="1">count</x> soubory | <x id="1">count</x> souborů' }])
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain(problem.replaceAll('"', '\\\\\\"'))
  })

  it('fails a piped text in place of the forms list', async () => {
    const piped: ScriptedResponse = { json: { items: [{ id: '1', text: '<x id="1">count</x> file | <x id="1">count</x> files', forms: [] }] } }
    const { adapter: target } = adapter([piped], 0)

    const result = await translate(target, 'en', ['one', 'other'])

    expect(result.translations).toEqual([])
    expect(result.errors?.[0]?.error).toContain('no forms list')
  })

  it('writes equal forms of a one-form source as one form', async () => {
    const { adapter: target } = adapter([forms(['other', 'Celkem: <x id="1">count</x>'], ['one', 'Celkem: <x id="1">count</x>'], ['few', 'Celkem: <x id="1">count</x>'])])

    const result = await translate(target, 'cs', ['one', 'few', 'other'], 'Gesamt: <x id="1">count</x>', true)

    expect(result.translations).toEqual([{ id: 'app::files', translatedValue: 'Celkem: <x id="1">count</x>' }])
  })

  it('does not accept one form other for a translation', async () => {
    const { adapter: target } = adapter([forms(['other', 'Celkem: <x id="1">count</x>'])], 0)

    const result = await translate(target, 'cs', ['one', 'few', 'other'], 'Gesamt: <x id="1">count</x>', true)

    expect(result.errors?.[0]?.error).toContain('category one, few missing')
  })

  it('keeps the text response for items without categories in the same batch', async () => {
    const model = scriptedModel([{ json: { items: [{ id: '1', text: 'n soubor | n soubory | n souborů', forms: [] }, { id: '2', text: 'Uložit', forms: [] }] } }])
    const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false })
    const target = new AiAdapter(ai, translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model, pipePlurals: true, pipePluralCategories: true })

    const result = await target.translateBatch({
      sourceLocale: 'de',
      targetLocale: 'cs',
      texts: [
        { id: 'app::files', key: 'files', value: 'n Datei | n Dateien | n Dateien', pipePluralForms: 3 },
        { id: 'app::save', key: 'save', value: 'Speichern' },
      ],
    })

    expect(result.translations).toEqual([
      { id: 'app::files', translatedValue: 'n soubor | n soubory | n souborů' },
      { id: 'app::save', translatedValue: 'Uložit' },
    ])
  })
})

describe('one-form label next to a count message', () => {
  const c = '<x id="1">count</x>'
  // The label is sent in a plain batch first, the count message in a plural batch of its own
  const mixed = (label: string): ScriptedResponse[] => [
    { json: { items: [{ id: '1', text: label }] } },
    { json: { items: [{ id: '1', text: '', forms: [['one', `${c} výpůjčka`], ['few', `${c} výpůjčky`], ['other', `${c} výpůjček`]].map(([category, text]) => ({ category, text })) }] } },
  ]

  function translateMixed(target: ReturnType<typeof adapter>['adapter']) {
    return target.translateBatch({
      sourceLocale: 'en',
      targetLocale: 'cs',
      texts: [
        { id: 'app::loans', key: 'loans', value: `${c} loans`, pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'other'], countMessage: true, countVariables: ['count'] },
        { id: 'app::shelf', key: 'shelf', value: `Loans (${c})`, pipePluralForms: 1, countVariables: ['count'] },
      ],
    })
  }

  it('sends the single form of the label and collapses equal forms without a retry', async () => {
    const { adapter: target, model } = adapter(mixed(`Půjčky (${c}) | Půjčky (${c}) | Půjčky (${c})`))

    const result = await translateMixed(target)

    expect(result.translations).toEqual(expect.arrayContaining([
      { id: 'app::loans', translatedValue: `${c} výpůjčka | ${c} výpůjčky | ${c} výpůjček` },
      { id: 'app::shelf', translatedValue: `Půjčky (${c})` },
    ]))
    expect(result.collapsedForms).toBe(1)
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(JSON.stringify(model.doGenerateCalls[0]!.prompt.filter(message => message.role === 'user'))).not.toContain('pipeCategories')
  })

  it('retries a label answered with different forms', async () => {
    const { adapter: target, model } = adapter([...mixed(`Půjčka (${c}) | Půjčky (${c})`), { json: { items: [{ id: '1', text: `Půjčky (${c})` }] } }])

    const result = await translateMixed(target)

    expect(result.translations).toContainEqual({ id: 'app::shelf', translatedValue: `Půjčky (${c})` })
    expect(result.collapsedForms).toBeUndefined()
    expect(model.doGenerateCalls).toHaveLength(3)
  })
})

describe('a locale rule with fewer categories than CLDR', () => {
  const c = '<x id="1">count</x>'
  const loans = (locale: string, categories: PluralForm[]) => ({ sourceLocale: 'en', targetLocale: locale,
    texts: [{ id: 'app::loans', key: 'loans', value: `${c} loans`, pipePluralForms: categories.length, pipePluralCategories: categories, countMessage: true, countVariables: ['count'] }] })
  const schemaOf = (call: { responseFormat?: unknown }) => JSON.stringify(call.responseFormat)
  const promptOf = (call: { prompt: unknown }) => JSON.stringify(call.prompt)

  it('limits the categories of the schema and names the rule in the payload', async () => {
    const { adapter: target, model } = adapter([forms(['one', `${c} ejemplar`], ['other', `${c} ejemplares`])])

    const result = await target.translateBatch(loans('es', ['one', 'other']))

    expect(result.translations).toEqual([{ id: 'app::loans', translatedValue: `${c} ejemplar | ${c} ejemplares` }])
    expect(schemaOf(model.doGenerateCalls[0]!)).toContain('"enum":["one","other"]')
    expect(promptOf(model.doGenerateCalls[0]!)).toContain('categoryRule')
  })

  it('drops forms of unlisted categories when every listed one is there, without a retry', async () => {
    const { adapter: target, model } = adapter([forms(['one', `${c} ejemplar`], ['many', `${c} de ejemplares`], ['other', `${c} ejemplares`])])

    const result = await target.translateBatch(loans('es', ['one', 'other']))

    expect(result.translations).toEqual([{ id: 'app::loans', translatedValue: `${c} ejemplar | ${c} ejemplares` }])
    expect(result.droppedForms).toBe(1)
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('still retries when a listed category is missing', async () => {
    const { adapter: target, model } = adapter([forms(['many', `${c} de ejemplares`], ['other', `${c} ejemplares`]), forms(['one', `${c} ejemplar`], ['other', `${c} ejemplares`])])

    const result = await target.translateBatch(loans('es', ['one', 'other']))

    expect(result.translations).toEqual([{ id: 'app::loans', translatedValue: `${c} ejemplar | ${c} ejemplares` }])
    expect(result.droppedForms).toBeUndefined()
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it.each<[string, PluralForm[], Array<[PluralForm, string]>]>([
    ['pl', ['one', 'few', 'many'], [['one', `${c} egzemplarz`], ['few', `${c} egzemplarze`], ['many', `${c} egzemplarzy`], ['other', `${c} egzemplarza`]]],
    ['ro', ['one', 'other'], [['one', `${c} exemplar`], ['few', `${c} exemplare`], ['other', `${c} de exemplare`]]],
  ])('limits %s %j and drops the unlisted CLDR category without a retry', async (locale, categories, answered) => {
    const { adapter: target, model } = adapter([forms(...answered)])

    const result = await target.translateBatch(loans(locale, categories))

    expect(schemaOf(model.doGenerateCalls[0]!)).toContain(`"enum":${JSON.stringify(categories)}`)
    expect(result.translations[0]?.translatedValue).toBe(answered.filter(([category]) => categories.includes(category)).map(([, text]) => text).join(' | '))
    expect(result.droppedForms).toBe(1)
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('keeps the request of a locale whose rule lists every CLDR category unchanged', async () => {
    const { adapter: target, model } = adapter([forms(['one', `${c} Exemplar`], ['other', `${c} Exemplare`])])

    await target.translateBatch(loans('de', ['one', 'other']))

    expect(schemaOf(model.doGenerateCalls[0]!)).toContain('"enum":["zero","one","two","few","many","other"]')
    expect(promptOf(model.doGenerateCalls[0]!)).not.toContain('categoryRule')
  })
})
