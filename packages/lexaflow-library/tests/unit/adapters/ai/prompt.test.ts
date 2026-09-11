import { describe, expect, it } from 'vitest'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import {
  buildInstructions,
  buildReviewInstructions,
  buildReviewPayload,
  buildUserPayload,
  formalityFor,
} from '../../../../src/adapters/ai/prompt.js'
import type { AiConfig } from '../../../../src/types/config.js'
import type { AiBatch } from '../../../../src/adapters/ai/batcher.js'

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', ...overrides })
}

describe('AI prompt builder', () => {
  it('snapshots default instructions', () => {
    expect(buildInstructions(config())).toMatchSnapshot()
  })

  it('snapshots formal custom instructions', () => {
    expect(buildInstructions(config({
      formality: 'more',
      customInstructions: ['Use concise verbs.', 'Translate “workspace” as “Arbeitsbereich”.'],
    }))).toMatchSnapshot()
  })

  it('snapshots review instructions', () => {
    expect(buildReviewInstructions(config({
      customInstructions: ['Use concise verbs.'],
    }))).toMatchSnapshot()
  })

  it('keeps instructions identical across locales and batches', () => {
    const resolved = config()
    const forGerman = buildInstructions(resolved)
    const forPolish = buildInstructions(resolved)

    expect(forGerman).toBe(forPolish)
  })

  it('maps formality and applies locale overrides', () => {
    const resolved = config({
      formality: 'prefer_more',
      formalityPerLocale: { de: 'prefer_less', pl: 'default' },
    })

    expect(formalityFor('fr', resolved)).toBe('formal')
    expect(formalityFor('de', resolved)).toBe('informal')
    expect(formalityFor('pl', resolved)).toBeNull()
  })

  it('snapshots a complete stable user payload', () => {
    const batch: AiBatch = {
      context: 'Checkout button',
      items: [{
        id: '1',
        key: 'cart.items_female',
        value: '<x id="1">count</x> Dashboard items',
        example: '3 Dashboard items',
        note: 'Shown after payment',
        maxLength: 32,
        pluralForm: 'few',
        contextVariant: 'female',
        generated: true,
      }],
      idMap: new Map([['1', ['common::cart.items::few::female']]]),
    }
    const resolved = config({
      formality: 'less',
      glossary: { de: { items: 'Elemente', Dashboard: 'Übersicht', Missing: 'Fehlt' } },
    })

    expect(buildUserPayload(batch, {
      sourceLocale: 'en',
      targetLocale: 'de',
      targetPluralForms: ['one', 'few', 'other'],
      config: resolved,
    })).toMatchSnapshot()
  })

  it('omits keys and plural forms when disabled or unused', () => {
    const batch: AiBatch = {
      items: [{ id: '1', key: 'save', value: 'Save' }],
      idMap: new Map([['1', ['common::save::::']]]),
    }
    const payload = JSON.parse(buildUserPayload(batch, {
      sourceLocale: 'en',
      targetLocale: 'pl',
      targetPluralForms: ['one', 'few', 'many', 'other'],
      config: config({ includeKeyContext: false }),
    })) as Record<string, unknown>

    expect(payload).not.toHaveProperty('pluralForms')
    expect(payload.items).toEqual([{ id: '1', text: 'Save' }])
  })

  it('builds the corrections-only review payload', () => {
    const batch: AiBatch = {
      context: 'Checkout button',
      items: [{ id: '1', key: 'save', value: 'Save', note: 'Action', maxLength: 12 }],
      idMap: new Map([['1', ['common::save::::']]]),
    }
    expect(buildReviewPayload(batch, {
      sourceLocale: 'en',
      targetLocale: 'de',
      config: config({ glossary: { de: { Save: 'Speichern' } } }),
    }, new Map([['1', 'Sichern']]))).toMatchSnapshot()
  })
})
