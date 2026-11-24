import { asSchema } from 'ai'
import { describe, expect, it } from 'vitest'
import { lengthRatio, measuresFor, plannedTokens, REASONING_TOKENS_PER_ITEM, REVIEW_CORRECTION_RATE, reviewOutputTokens, sumItemTokens, translationOutputTokens } from '../../../../src/adapters/ai/cost-model.js'
import { RequestPlanner } from '../../../../src/adapters/ai/plan.js'
import { PROVIDER_INFO } from '../../../../src/adapters/ai/provider-info.js'
import { pluralTranslationSchema, TranslationResponseSchema } from '../../../../src/adapters/ai/response.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import type { AiBatch, AiBatchItem } from '../../../../src/adapters/ai/batcher.js'

const config = AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'not-a-real-key', model: 'claude-haiku-5-5', review: false })
const planner = new RequestPlanner(config, { pipePlurals: true, pipePluralCategories: true }, { translation: 'claude-haiku-5-5', review: 'claude-haiku-5-5' })
const scope = { sourceLocale: 'en', targetLocale: 'pl' }
const batch = (pipePluralCategories?: Array<'one' | 'few' | 'many' | 'other'>): AiBatch => ({
  items: [{ id: '1', key: 'files', value: 'files', ...(pipePluralCategories && { pipePluralForms: 4, pipePluralCategories }) }],
  idMap: new Map([['1', ['app::files']]]),
})

describe('plannedTokens', () => {
  it('charges the reading envelope and reasoning per requested reading', async () => {
    const request = planner.review(batch(), scope, new Map(), true)
    const measures = measuresFor(config, text => text.length)
    const reasoning = { ...config, reviewReasoning: 'medium' } as const
    const noReadings = await plannedTokens({ ...request, readingCount: 0 }, reasoning, measures)
    const three = await plannedTokens({ ...request, readingCount: 3 }, reasoning, measures)
    expect(noReadings.outputTokens).toBe(await measures.output('{"readings":[]}'))
    expect(three.outputTokens - noReadings.outputTokens).toBe(3 * (48 + REASONING_TOKENS_PER_ITEM.medium))
    expect(three.inputTokens).toBe(noReadings.inputTokens)
  })

  it('budgets the counterexample when a reviewed candidate introduces a critical constraint', async () => {
    const item = { id: '1', key: 'notice', value: 'Save' }
    const estimate = (translation: string) => reviewOutputTokens([item], false, { reviewReasoning: 'none', reviewMeaning: true }, 'de', text => text.length, new Map([['1', translation]]))
    expect(await estimate('Speichern ist erforderlich.')).toBeGreaterThan(await estimate('Speichern'))
  })

  it('counts the JSON schema sent for the response shape instead of a fixed overhead', async () => {
    const count = (text: string) => text.length
    const measures = measuresFor(config, count)
    const plain = planner.translation(batch(), scope)
    const plural = planner.translation(batch(['one', 'few', 'many', 'other']), scope)
    const [plainTokens, pluralTokens] = await Promise.all([plannedTokens(plain, config, measures), plannedTokens(plural, config, measures)])
    const factor = PROVIDER_INFO.anthropic.inputTokenFactor ?? 1
    const schema = async (value: Parameters<typeof asSchema>[0]) => Math.ceil(JSON.stringify(await asSchema(value).jsonSchema).length * factor)
    const fixed = PROVIDER_INFO.anthropic.requestOverheadTokens ?? 0
    const payload = async (text: string) => Math.ceil(text.length * factor)

    expect(plural.shape.plural).toBe(true)
    expect(plainTokens.inputTokens).toBe(plainTokens.instructionTokens + await payload(plain.payload) + fixed + await schema(TranslationResponseSchema))
    expect(pluralTokens.inputTokens).toBe(pluralTokens.instructionTokens + await payload(plural.payload) + fixed + await schema(pluralTranslationSchema(plural.shape.categories)))
    expect(pluralTokens.prefixTokens).toBe(pluralTokens.instructionTokens + fixed + await schema(pluralTranslationSchema(plural.shape.categories)))
  })
})

describe('output model', () => {
  const count = (text: string) => text.length
  const item = (id: string, value: string) => ({ id, key: id, value })

  it('counts the JSON-encoded answer, so escaped quotes and tags cost what the model writes', async () => {
    const plain = await translationOutputTokens([item('1', 'ab')], false, 'fr', count)
    const quoted = await translationOutputTokens([item('1', 'a"')], false, 'fr', count)
    expect(quoted - plain).toBe(Math.ceil(3 * lengthRatio('fr')) - Math.ceil(2 * lengthRatio('fr')))
  })

  it('scales the answer by the target language', async () => {
    expect(lengthRatio('pl')).toBeGreaterThan(lengthRatio('fr'))
    expect(lengthRatio('pt-BR')).toBe(lengthRatio('pt'))
    expect(lengthRatio('xx')).toBe(lengthRatio('und'))
    expect(lengthRatio('constructor')).toBe(lengthRatio('und'))
    const items = [item('1', 'Save the changes to the document')]
    expect(await translationOutputTokens(items, false, 'pl', count)).toBeGreaterThan(await translationOutputTokens(items, false, 'fr', count))
  })

  it('counts a plain item twice only inside a plural-shaped request, a plural item once', async () => {
    const items = [item('1', 'Save the changes')]
    const plain = await translationOutputTokens(items, false, 'de', count)
    const plural = await translationOutputTokens(items, true, 'de', count)
    expect(plural - plain).toBeGreaterThanOrEqual(Math.ceil(JSON.stringify('Save the changes').length * lengthRatio('de')) - 2)
    const files: AiBatchItem = { ...item('1', '1 file | <x id="1">n</x> files'), pipePluralForms: 2, pipePluralCategories: ['one', 'other'] }
    const answer = Math.ceil(count(JSON.stringify(files.value).slice(1, -1)) * lengthRatio('de'))
    const skeleton = count(`${JSON.stringify({ id: '1', text: '', forms: [{ category: 'one', text: '' }, { category: 'other', text: '' }] })},`)
    expect(await translationOutputTokens([files], true, 'de', count)).toBe(skeleton + answer + count('{"items":[]}'))
  })

  it('adds a reasoning allowance per item and level, billed as output, for translation and review', async () => {
    expect(REASONING_TOKENS_PER_ITEM.none).toBe(0)
    expect(REASONING_TOKENS_PER_ITEM.low).toBeGreaterThan(REASONING_TOKENS_PER_ITEM.minimal)
    expect(REASONING_TOKENS_PER_ITEM.high).toBeGreaterThan(REASONING_TOKENS_PER_ITEM.medium)
    const measures = measuresFor(config, count)
    const batch40: AiBatch = { items: Array.from({ length: 40 }, (_, index) => item(String(index + 1), 'Save')), idMap: new Map() }
    const translations = new Map(batch40.items.map(entry => [entry.id, 'Speichern']))
    const plan = (reasoning: 'none' | 'low', reviewReasoning: 'none' | 'low') => {
      const tuned = { ...config, reasoning, reviewReasoning }
      const p = new RequestPlanner(tuned, {}, { translation: 'claude-haiku-5-5', review: 'claude-haiku-5-5' })
      return Promise.all([
        plannedTokens(p.translation(batch40, scope), tuned, measures),
        plannedTokens(p.review(batch40, scope, translations, false), tuned, measures),
      ])
    }
    const [[translationOff, reviewOff], [translationLow, reviewLow]] = await Promise.all([plan('none', 'none'), plan('low', 'low')])
    expect(translationLow.outputTokens - translationOff.outputTokens).toBe(40 * REASONING_TOKENS_PER_ITEM.low)
    expect(reviewLow.outputTokens - reviewOff.outputTokens).toBe(40 * REASONING_TOKENS_PER_ITEM.low)
  })

  it('sums every item of a translation request, answering a plain item twice in a plural-shaped request', async () => {
    const answer = (value: string) => Math.ceil(JSON.stringify(value).slice(1, -1).length * lengthRatio('de'))
    const items = [item('1', 'Save'), item('2', 'Open the file')]
    const skeleton = (id: string) => count(`${JSON.stringify({ id, text: '', forms: [{ category: 'other', text: '' }] })},`)
    expect(await translationOutputTokens(items, true, 'de', count))
      .toBe(skeleton('1') + 2 * answer('Save') + skeleton('2') + 2 * answer('Open the file') + count('{"items":[]}'))
  })

  it('models review output as confirmed ids plus corrections for a share of the items', async () => {
    const answer = (value: string) => Math.ceil(JSON.stringify(value).slice(1, -1).length * lengthRatio('de'))
    const items = [item('1', 'Save'), item('2', 'Open the file')]
    const correction = (id: string, value: string, copies: number) => count(`${JSON.stringify({ id, text: '', ...(copies === 2 && { forms: [{ category: 'other', text: '' }] }), reason: '' })},`) + answer(value) * copies + 20
    const overhead = count(JSON.stringify({ corrections: [], confirmedIds: ['1', '2'] }))
    for (const [plural, copies] of [[false, 1], [true, 2]] as const) {
      const corrections = correction('1', 'Save', copies) + correction('2', 'Open the file', copies)
      expect(await reviewOutputTokens(items, plural, { reviewReasoning: 'low' }, 'de', count))
        .toBe(overhead + Math.ceil(corrections * REVIEW_CORRECTION_RATE) + 2 * REASONING_TOKENS_PER_ITEM.low)
    }
  })

  it('plans a flagged review with the review output model', async () => {
    const measures = measuresFor(config, count)
    const reviewBatch: AiBatch = { items: [item('1', 'Save'), item('2', 'Open the file')], idMap: new Map() }
    const translations = new Map([['1', 'Speichern'], ['2', 'Datei öffnen']])
    const [review, flagged] = await Promise.all([
      plannedTokens(planner.review(reviewBatch, scope, translations, false), config, measures),
      plannedTokens(planner.review(reviewBatch, scope, translations, true), config, measures),
    ])
    const expected = await reviewOutputTokens(reviewBatch.items, false, config, 'pl', measures.output)
    expect(review.outputTokens).toBe(expected)
    expect(flagged.outputTokens).toBe(expected)
  })

  it('sums item tokens with a per-item factor', async () => {
    expect(await sumItemTokens([item('1', 'abc'), item('2', 'de')], count, () => 2)).toBe(10)
    expect(await sumItemTokens([item('1', 'abc'), item('2', 'de')], count)).toBe(5)
  })
})
