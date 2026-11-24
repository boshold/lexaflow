import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { aiInstructionOptions, RequestPlanner } from '../../../../src/adapters/ai/plan.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import type { AiBatch } from '../../../../src/adapters/ai/batcher.js'

const config = AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'not-a-real-key', model: 'claude-haiku-5-5', review: false })
const planner = new RequestPlanner(config, {}, { translation: 'translator', review: 'reviewer' })
const scope = { sourceLocale: 'en', targetLocale: 'de' }
const batch: AiBatch = {
  items: [{ id: '1', key: 'save', value: 'Save' }, { id: '2', key: 'open', value: 'Open' }],
  idMap: new Map([['1', ['app::save']], ['2', ['app::open']]]),
}
const payloadOf = (payload: string): Record<string, unknown> => z.record(z.string(), z.unknown()).parse(JSON.parse(payload))

describe('aiInstructionOptions', () => {
  it('enables pipe plurals for Vue formats and categories only in CLDR mode', () => {
    expect(aiInstructionOptions({ outputFormat: 'vue-i18n' })).toEqual({ pipePlurals: true, pipePluralCategories: false })
    expect(aiInstructionOptions({ outputFormat: 'nuxt-i18n', output: { pipePlurals: 'cldr' } })).toEqual({ pipePlurals: true, pipePluralCategories: true })
    expect(aiInstructionOptions({ outputFormat: 'i18next', output: { pipePlurals: 'cldr' } })).toEqual({ pipePlurals: false, pipePluralCategories: false })
  })
})

describe('RequestPlanner', () => {
  it('plans a first pass as translation and a request with context as retry', () => {
    const first = planner.translation(batch, scope)
    expect(first).toMatchObject({ kind: 'translation', model: 'translator', targetLocale: 'de', shape: { name: 'translation', plural: false } })
    const retry = planner.translation(batch, scope, { problem: 'placeholder missing', previousAttempt: 'Speichern' })
    expect(retry.kind).toBe('retry')
    expect(payloadOf(retry.payload)).toEqual({ ...payloadOf(first.payload), previousAttempt: 'Speichern', problem: 'placeholder missing' })
    expect(payloadOf(planner.translation(batch, scope, { problem: 'too long' }).payload)).not.toHaveProperty('previousAttempt')
  })

  it('adds per-item retry context only to the items that have one', () => {
    const retry = planner.translation(batch, scope, new Map([['2', { problem: 'quotes', previousAttempt: 'Öffnen"' }]]))
    expect(retry.kind).toBe('retry')
    expect(payloadOf(retry.payload)).toMatchObject({ items: [
      expect.not.objectContaining({ problem: expect.anything() }),
      expect.objectContaining({ id: '2', problem: 'quotes', previousAttempt: 'Öffnen"' }),
    ] })
  })

  it('plans reviews with the review model, kind and instructions', () => {
    const translations = new Map([['1', 'Speichern'], ['2', 'Öffnen']])
    const review = planner.review(batch, scope, translations, false)
    const flagged = planner.review(batch, scope, translations, true)
    expect(review).toMatchObject({ kind: 'review', model: 'reviewer', shape: { name: 'review', plural: false } })
    expect(flagged).toMatchObject({ kind: 'flagged-review', model: 'reviewer', shape: { name: 'review', plural: false } })
    expect(flagged.instructions).not.toBe(review.instructions)
  })
})

it('reuses shared instructions and caches a separate set for each configured locale', () => {
  expect(planner.instructionsFor('de')).toBe(planner.instructionsFor('fr'))
  const localized = new RequestPlanner({ ...config, customInstructions: {
    de: ['Use German terminology'], fr: ['Use French terminology'],
  } }, {}, { translation: 'translator', review: 'reviewer' })
  const german = localized.instructionsFor('de')
  const french = localized.instructionsFor('fr')
  expect(localized.instructionsFor('de')).toBe(german)
  expect(french).not.toBe(german)
  for (const text of Object.values(german)) {
    expect(text).toContain('Use German terminology')
    expect(text).not.toContain('Use French terminology')
  }
  expect(localized.translation(batch, { ...scope, targetLocale: 'fr' }).instructions).toContain('Use French terminology')
})
