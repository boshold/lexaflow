import { describe, expect, it } from 'vitest'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import {
  CATEGORY_RULE,
  FIXED_VARIABLE_RULE,
  ONE_FORM_RULE,
  restrictedCategories,
  responseShape,
  buildInstructions,
  buildReviewInstructions,
  buildReviewPayload,
  buildUserPayload,
  customInstructionsFor,
  formalityFor,
  hasLocaleInstructions,
  TERM_NOTES_RULE,
} from '../../../../src/adapters/ai/prompt.js'
import { z } from 'zod'
import type { AiConfig } from '../../../../src/types/config.js'
import type { AiBatch } from '../../../../src/adapters/ai/batcher.js'
import type { PluralForm } from '../../../../src/types/entry.js'

const GlossarySchema = z.object({ glossary: z.record(z.string(), z.string()) })
const PayloadSchema = z.record(z.string(), z.unknown())

function config(overrides: Partial<z.input<typeof AiConfigSchema>> = {}): AiConfig {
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

  it('tells the translator to inflect glossary terms and add nothing from key or context', () => {
    const instructions = buildInstructions(config())
    expect(instructions).toContain('Leave out facts, permissions and qualifiers supplied only as background, including in custom instructions.')
    expect(instructions).toContain('A glossary translation takes the grammatical form the sentence needs')
  })

  it('keeps action roles, message intent and inclusive limits explicit during generation', () => {
    const instructions = buildInstructions(config())
    expect(instructions).toContain('same actor, action and object')
    expect(instructions).toContain('Preserve every separate action, condition and consequence')
    expect(instructions).toContain('Preserve differences in who is addressed or counted.')
    expect(instructions).toContain('Distinguish giving approval from checking a status.')
    expect(instructions).toContain('user instruction as an instruction and a system status as a status')
    expect(instructions).toContain('whether a time or quantity limit includes its endpoint')
  })

  it('treats additions as errors in review and inflects a glossary term in a flagged correction', () => {
    const instructions = buildReviewInstructions(config(), undefined, false)
    expect(instructions).toContain('Remove facts, permissions and qualifiers supplied only as background, including in custom instructions.')
    expect(instructions).toContain('Preserve every action, actor, condition and consequence.')
    expect(instructions).toContain('Keep instructions as instructions and status messages as status messages.')
    expect(instructions).toContain('Check each source clause against the translation with the same ID.')
    expect(instructions).toContain('Confirm natural, meaning-equivalent wording as it stands.')
    expect(instructions).toContain('edit only what fixes it and keep every correct part.')
    expect(buildReviewInstructions(config(), undefined, false)).not.toContain('insert the term in the grammatical form')
    expect(buildReviewInstructions(config(), undefined, true)).toContain('when a glossary flag is a real error, insert the term in the grammatical form the sentence needs')
  })

  it('keeps instructions identical across locales and batches', () => {
    const resolved = config()
    const forGerman = buildInstructions(resolved)
    const forPolish = buildInstructions(resolved)

    expect(forGerman).toBe(forPolish)
  })

  it('adds per-locale custom instructions after the global ones', () => {
    const resolved = config({
      customInstructions: {
        '*': ['Keep the tone short and neutral.'],
        pl: ['After numbers, use the noun form that fits the number.'],
        es: ['Keep the capital letter of glossary terms that form a whole label.'],
      },
    })

    const polish = buildInstructions(resolved, { targetLocale: 'pl' })
    expect(polish).toContain('5. Custom instructions\nKeep the tone short and neutral.\nAfter numbers, use the noun form that fits the number.\n\n6. Output')
    expect(polish).not.toContain('capital letter')
    expect(buildInstructions(resolved, { targetLocale: 'fr' })).toContain('5. Custom instructions\nKeep the tone short and neutral.\n\n6. Output')
    expect(buildReviewInstructions(resolved, 'es')).toContain('Keep the tone short and neutral.\nKeep the capital letter')
    expect(buildInstructions(config({ customInstructions: { de: ['Only German.'] } }), { targetLocale: 'fr' }))
      .toContain('5. Custom instructions\nNo additional instructions.')
  })

  it('keeps the list form identical for every locale', () => {
    const resolved = config({ customInstructions: ['Use concise verbs.'] })
    expect(buildInstructions(resolved, { targetLocale: 'pl' })).toBe(buildInstructions(resolved))
    expect(customInstructionsFor(['a'], 'pl')).toEqual(['a'])
    expect(hasLocaleInstructions(['a'])).toBe(false)
    expect(hasLocaleInstructions({ '*': ['a'] })).toBe(false)
    expect(hasLocaleInstructions({ '*': ['a'], pl: [] })).toBe(false)
    expect(hasLocaleInstructions({ pl: ['b'] })).toBe(true)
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

  it.each([
    ['more', 'formal', 'German Sie or French vous'],
    ['prefer_more', 'formal', 'German Sie or French vous'],
    ['less', 'informal', 'German du or French tu'],
    ['prefer_less', 'informal', 'German du or French tu'],
    ['default', null, 'natural UI default'],
  ] as const)('keeps the %s setting consistent between instructions and payload', (formality, value, guidance) => {
    const resolved = config({ formality })
    expect(buildInstructions(resolved)).toContain(guidance)
    expect(formalityFor('fr', resolved)).toBe(value)
  })

  it('snapshots a complete stable user payload', () => {
    const batch: AiBatch = {
      items: [{
        id: '1',
        key: 'cart.items_female',
        context: 'Checkout button',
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

  it('keeps context, note and example on their own items when one payload mixes contexts', () => {
    const batch: AiBatch = {
      items: [
        { id: '1', key: 'map.bank', value: 'Bank', context: 'Hiking map legend: the edge of a river', example: 'Walk along the bank' },
        { id: '2', key: 'wallet.bank', value: 'Bank', context: 'Payment settings', note: 'The financial institution' },
        { id: '3', key: 'wallet.save', value: 'Save', context: 'Payment settings' },
      ],
      idMap: new Map([['1', ['app::map.bank']], ['2', ['app::wallet.bank']], ['3', ['app::wallet.save']]]),
    }
    const payload = z.object({ items: z.array(z.record(z.string(), z.unknown())) })
      .parse(JSON.parse(buildUserPayload(batch, { sourceLocale: 'en', targetLocale: 'de', config: config() })))
    expect(payload).not.toHaveProperty('context')
    expect(payload.items).toEqual([
      { id: '1', key: 'map.bank', text: 'Bank', context: 'Hiking map legend: the edge of a river', example: 'Walk along the bank' },
      { id: '2', key: 'wallet.bank', text: 'Bank', context: 'Payment settings', note: 'The financial institution' },
      { id: '3', key: 'wallet.save', text: 'Save', context: 'Payment settings' },
    ])
    expect(buildInstructions(config(), { targetLocale: 'de' })).toContain("Each item's context, note and example apply to that item only.")
    expect(buildReviewInstructions(config(), 'de')).toContain("Each item's context, note and example apply to that item only.")
  })

  it('sends the longest glossary key that matches, and a shorter key only where it occurs on its own', () => {
    const glossary = { de: { key: 'Taste', 'car key': 'Autoschlüssel', light: 'Licht' } }
    const sent = (values: string[]): Record<string, string> => GlossarySchema.parse(JSON.parse(buildUserPayload({
      items: values.map((value, index) => ({ id: String(index + 1), key: `k${index}`, value })),
      idMap: new Map(values.map((_, index) => [String(index + 1), [`common::k${index}::::`]])),
    }, { sourceLocale: 'en', targetLocale: 'de', config: config({ glossary }) }))).glossary
    expect(sent(['Lost car key'])).toEqual({ 'car key': 'Autoschlüssel' })
    expect(sent(['Lost car key', 'Press any key'])).toEqual({ 'car key': 'Autoschlüssel', key: 'Taste' })
  })

  it('omits keys and plural forms when disabled or unused', () => {
    const batch: AiBatch = {
      items: [{ id: '1', key: 'save', value: 'Save' }],
      idMap: new Map([['1', ['common::save::::']]]),
    }
    const payload = PayloadSchema.parse(JSON.parse(buildUserPayload(batch, {
      sourceLocale: 'en',
      targetLocale: 'pl',
      targetPluralForms: ['one', 'few', 'many', 'other'],
      config: config({ includeKeyContext: false }),
    })))

    expect(payload).not.toHaveProperty('pluralForms')
    expect(payload.items).toEqual([{ id: '1', text: 'Save' }])
  })

  it('explains pipe plurals only when enabled', () => {
    const resolved = config()
    expect(buildInstructions(resolved)).not.toContain('pipeForms')
    const withPipes = buildInstructions(resolved, { pipePlurals: true })
    expect(withPipes).toContain('" | " separates the plural forms of one message')
    expect(withPipes).toContain('exactly that many forms')
    expect(withPipes).toContain('same order as the source')
    expect(withPipes).toContain('Items without pipeForms must not contain a raw " | ".')
    expect(buildInstructions(resolved, { pipePlurals: false })).toBe(buildInstructions(resolved))
  })

  it('sends the pipe plural form count per item', () => {
    const batch: AiBatch = {
      items: [
        { id: '1', key: 'comments', value: 'Gabel | Gabeln', pipePluralForms: 2 },
        { id: '2', key: 'save', value: 'Speichern', pipePluralForms: 1 },
      ],
      idMap: new Map([['1', ['common::comments::::']], ['2', ['common::save::::']]]),
    }
    const payload = PayloadSchema.parse(JSON.parse(buildUserPayload(batch, {
      sourceLocale: 'de',
      targetLocale: 'pl',
      config: config({ includeKeyContext: false }),
    })))

    expect(payload.items).toEqual([
      { id: '1', text: 'Gabel | Gabeln', pipeForms: 2 },
      { id: '2', text: 'Speichern', pipeForms: 1 },
    ])
    expect(payload.formRule).toBe(ONE_FORM_RULE)
  })

  it('names the single form of a count label next to a count message in CLDR mode', () => {
    const categories = ['one', 'few', 'many', 'other'] as const
    const batch: AiBatch = {
      items: [
        { id: '1', key: 'loans', value: '<x id="1">count</x> loans', pipePluralForms: 4, pipePluralCategories: [...categories], countMessage: true, countVariables: ['count'] },
        { id: '2', key: 'shelf', value: 'Loans (<x id="1">count</x>)', pipePluralForms: 1, countVariables: ['count'] },
      ],
      idMap: new Map([['1', ['loans']], ['2', ['shelf']]]),
    }
    const payload = z.object({ formRule: z.string().optional(), items: z.array(z.record(z.string(), z.unknown())) })
      .parse(JSON.parse(buildUserPayload(batch, { sourceLocale: 'en', targetLocale: 'cs', config: config({ includeKeyContext: false }) })))
    expect(payload.formRule).toBe(ONE_FORM_RULE)
    expect(payload.items[0]).toMatchObject({ pipeForms: 4, pipeCategories: 'one | few | many | other' })
    expect(payload.items[1]).toEqual({ id: '2', text: 'Loans (<x id="1">count</x>)', pipeForms: 1 })
  })

  it.each<[string, PluralForm[], PluralForm[] | undefined]>([
    ['es', ['one', 'other'], ['one', 'other']],
    ['cs', ['one', 'few', 'other'], ['one', 'few', 'other']],
    ['pl', ['one', 'few', 'many'], ['one', 'few', 'many']],
    ['ro', ['one', 'other'], ['one', 'other']],
    ['de', ['one', 'other'], undefined],
    ['ru', ['one', 'few', 'many', 'other'], undefined],
  ])('limits the categories of %s %j to %j', (locale, categories, expected) => {
    expect(restrictedCategories([{ pipePluralForms: categories.length, pipePluralCategories: categories }], locale)).toEqual(expected)
  })

  it('keeps other in a limited review schema for the one-entry count correction', () => {
    const items = [{ pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'] satisfies PluralForm[] }]
    expect(responseShape('translation', items, 'pl')).toEqual({ name: 'translation-plural:one|few|many', plural: true, categories: ['one', 'few', 'many'] })
    expect(responseShape('review', items, 'pl')).toEqual({ name: 'review-plural:one|few|many|other', plural: true, categories: ['one', 'few', 'many', 'other'] })
  })

  it('leaves structured plurals and one-form items unlimited', () => {
    expect(restrictedCategories([{ pipePluralForms: 1 }], 'es')).toBeUndefined()
    expect(responseShape('translation', [{}], 'es')).toEqual({ name: 'translation', plural: false })
  })

  it('names the listed categories as the only ones in a limited request', () => {
    const batch: AiBatch = { items: [{ id: '1', key: 'loans', value: '<x id="1">count</x> loans', pipePluralForms: 2, pipePluralCategories: ['one', 'other'] }], idMap: new Map([['1', ['loans']]]) }
    const payload = z.looseObject({ categoryRule: z.string().optional() })
    expect(payload.parse(JSON.parse(buildUserPayload(batch, { sourceLocale: 'en', targetLocale: 'es', config: config() }))).categoryRule).toBe(CATEGORY_RULE)
    expect(payload.parse(JSON.parse(buildUserPayload(batch, { sourceLocale: 'en', targetLocale: 'de', config: config() }))).categoryRule).toBeUndefined()
    expect(CATEGORY_RULE).toContain('no other category, even when the target language has more plural categories')
  })

  it('names the variables besides the count of a count message, with a rule only in such requests', () => {
    const c = '<x id="1">count</x>'
    const t = '<x id="2">total</x>'
    const item = (id: string, value: string, countMessage = true) => ({ id, key: id, value, pipePluralForms: 2, ...(countMessage && { countMessage: true }), countVariables: ['count'] })
    const payload = z.looseObject({ variableRule: z.string().optional(), items: z.array(z.looseObject({ id: z.string(), fixedVariables: z.array(z.string()).optional() })) })
    const build = (items: ReturnType<typeof item>[]) => payload.parse(JSON.parse(buildUserPayload({ items, idMap: new Map(items.map(entry => [entry.id, [entry.key]])) }, { sourceLocale: 'en', targetLocale: 'fr', config: config() })))
    const mixed = build([item('1', `${c} of ${t} books | ${c} of ${t} books`), item('2', `${c} loans | ${c} loans`), item('3', `${t} shelves`, false)])
    expect(mixed.variableRule).toBe(FIXED_VARIABLE_RULE)
    expect(mixed.items.map(entry => entry.fixedVariables)).toEqual([['total'], undefined, undefined])
    expect(build([item('2', `${c} loans | ${c} loans`)]).variableRule).toBeUndefined()
    expect(FIXED_VARIABLE_RULE).toContain('keep the same wording in every form, chosen so that it is correct for any value of that variable')
    expect(FIXED_VARIABLE_RULE).toContain('Only the words that belong to the count change between forms')
  })

  it('sends the mapped count branch to a single-category target for translation and review', () => {
    const text = '<x id="1">count</x> sheets available'
    const batch: AiBatch = { items: [{ id: '1', key: 'sheets', value: 'One sheet available | ' + text, pipePluralForms: 1,
      pluralProfile: { mode: 'cldr', locale: 'ja', decimals: 'last', forms: 1, categories: ['other'], sourceFormIndices: [1], leadingZero: false } }], idMap: new Map() }
    const ctx = { sourceLocale: 'en', targetLocale: 'ja', config: config() }
    expect(JSON.parse(buildUserPayload(batch, ctx)).items[0].text).toBe(text)
    expect(JSON.parse(buildReviewPayload(batch, ctx, new Map())).items[0].source).toBe(text)
  })

  it('keeps a request without plural items byte-identical', () => {
    const batch: AiBatch = {
      items: [
        { id: '1', key: 'shelf', value: 'Loans (<x id="1">count</x>)', pipePluralForms: 1, countVariables: ['count'] },
        { id: '2', key: 'save', value: 'Save', pipePluralForms: 1 },
      ],
      idMap: new Map([['1', ['shelf']], ['2', ['save']]]),
    }
    expect(buildUserPayload(batch, { sourceLocale: 'en', targetLocale: 'cs', config: config({ includeKeyContext: false }) })).toBe(
      '{"sourceLanguage":{"code":"en","name":"English"},"targetLanguage":{"code":"cs","name":"Czech"},"formality":"formal","glossary":{},'
        + '"items":[{"id":"1","text":"Loans (<x id=\\"1\\">count</x>)"},{"id":"2","text":"Save"}]}')
  })

  it.each(['en', 'ru'])('authorizes count omission only for proven singleton slots in %s', locale => {
    const categories = locale === 'en' ? ['one', 'other'] as const : ['one', 'few', 'many', 'other'] as const
    const batch: AiBatch = { items: [{ id: '1', key: 'items', value: '<x id="1">count</x> items', pipePluralForms: categories.length,
      pipePluralCategories: [...categories], countVariables: ['count'], pluralProfile: { mode: 'cldr', locale, decimals: 'cldr', forms: categories.length, categories, leadingZero: false } }], idMap: new Map([['1', ['original']]]) }
    const payload = z.object({ items: z.array(z.object({ optionalCountForms: z.array(z.object({ index: z.number(), variables: z.array(z.string()) })).optional() })) })
      .parse(JSON.parse(buildUserPayload(batch, { sourceLocale: 'de', targetLocale: locale, config: config() })))
    expect(payload.items[0]?.optionalCountForms).toEqual(locale === 'en' ? [{ index: 0, variables: ['count'] }] : undefined)
    expect(buildInstructions(config(), { pipePlurals: true, pipePluralCategories: true })).toContain('only tag-omission exception is item.optionalCountForms')
    expect(buildInstructions(config(), { pipePlurals: true })).not.toContain('only tag-omission exception')
  })

  it('keeps the count placeholder by default and lets an optional omission drop only the number', () => {
    const rules = buildInstructions(config(), { pipePlurals: true, pipePluralCategories: true })
    expect(rules).toContain('Only the count number itself may be left out or replaced by a word; keep everything else of the sentence')
    expect(rules).toContain('never put the noun of another variable in the singular because of it')
    expect(rules).toContain('keeping the placeholder is the default')
    expect(rules).toContain('Keep the count placeholder in every form where the source message has it, the one form included')
    expect(rules).toContain('never write a number such as 1 in place of the placeholder')
    expect(buildInstructions(config(), { pipePlurals: true })).not.toContain('Only the count number itself')
    expect(buildInstructions(config(), { pipePlurals: true })).not.toContain('never write a number such as 1')
  })

  it('explains target plural categories only with the cldr option', () => {
    const resolved = config()
    const cldr = buildInstructions(resolved, { pipePlurals: true, pipePluralCategories: true })
    expect(cldr).toContain('return the forms in "forms", one entry {"category", "text"} for each listed plural category of the target language')
    expect(cldr).toContain('with every sentence of the source')
    expect(cldr).not.toContain('same order as the source')
    expect(buildInstructions(resolved, { pipePlurals: true, pipePluralCategories: false })).toBe(buildInstructions(resolved, { pipePlurals: true }))
  })

  it('names the plural category of each pipe form', () => {
    const batch: AiBatch = {
      items: [{ id: '1', key: 'comments', value: 'Gabel | Gabeln', pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'] }],
      idMap: new Map([['1', ['common::comments::::']]]),
    }
    const ctx = { sourceLocale: 'de', targetLocale: 'pl', config: config({ includeKeyContext: false }) }
    const payload = PayloadSchema.parse(JSON.parse(buildUserPayload(batch, ctx)))
    expect(payload.items).toEqual([{ id: '1', text: 'Gabel | Gabeln', pipeForms: 3, pipeCategories: 'one | few | many' }])
    const review = z.object({ items: z.array(z.unknown()) }).parse(JSON.parse(buildReviewPayload(batch, ctx, new Map([['1', 'Plik | Pliki | Plików']]))))
    expect(review.items[0]).toMatchObject({ pipeForms: 3, pipeCategories: 'one | few | many' })
  })

  it('builds the corrections-only review payload', () => {
    const batch: AiBatch = {
      items: [{ id: '1', key: 'save', value: 'Save', context: 'Checkout button', note: 'Action', maxLength: 12 }],
      idMap: new Map([['1', ['common::save::::']]]),
    }
    expect(buildReviewPayload(batch, {
      sourceLocale: 'en',
      targetLocale: 'de',
      config: config({ glossary: { de: { Save: 'Speichern' } } }),
    }, new Map([['1', 'Sichern']]))).toMatchSnapshot()
  })

  describe('term notes', () => {
    const notes = { Mouse: 'the pointing device, never the animal', Keyboard: 'the input device with keys' }
    const ctx = (termNotes: Record<string, string> = notes) => ({ sourceLocale: 'en', targetLocale: 'de', config: config({ termNotes }) })
    const batch = (...values: string[]): AiBatch => ({
      items: values.map((value, index) => ({ id: String(index + 1), key: `key${index}`, value })),
      idMap: new Map(values.map((_, index) => [String(index + 1), [`app::key${index}::::`]])),
    })
    const NotesSchema = z.object({ noteRule: z.string().optional(), notes: z.array(z.object({ term: z.string(), note: z.string() })).optional() })

    it('sends the notes of the terms in the batch, with one rule, after the glossary', () => {
      const payload = buildUserPayload(batch('Move the mouses', 'Save'), ctx())
      expect(NotesSchema.parse(JSON.parse(payload))).toEqual({
        noteRule: TERM_NOTES_RULE,
        notes: [{ term: 'Mouse', note: 'the pointing device, never the animal' }],
      })
      expect(Object.keys(z.record(z.string(), z.unknown()).parse(JSON.parse(payload)))).toEqual([
        'sourceLanguage', 'targetLanguage', 'formality', 'glossary', 'noteRule', 'notes', 'items',
      ])
    })

    it('sends the same request as without notes when no term is in the batch', () => {
      expect(buildUserPayload(batch('Save', 'Open the file'), ctx())).toBe(buildUserPayload(batch('Save', 'Open the file'), ctx({})))
      const translations = new Map([['1', 'Wasser']])
      expect(buildReviewPayload(batch('Water'), ctx(), translations)).toBe(buildReviewPayload(batch('Water'), ctx({}), translations))
    })

    it('sends the notes in review and flagged review requests', () => {
      const translations = new Map([['1', 'Bewege die Maus'], ['2', 'Tastatur']])
      const review = NotesSchema.parse(JSON.parse(buildReviewPayload(batch('Move the mouse', 'Keyboard'), ctx(), translations)))
      expect(review.notes?.map(note => note.term)).toEqual(['Keyboard', 'Mouse'])
      const flagged = NotesSchema.parse(JSON.parse(buildReviewPayload(batch('Move the mouse'), ctx(), translations, new Map([['1', ['glossary: missing']]]))))
      expect(flagged).toEqual({ noteRule: TERM_NOTES_RULE, notes: [{ term: 'Mouse', note: 'the pointing device, never the animal' }] })
    })
  })
})


describe('review item metadata', () => {
  it('keeps gender, plural category, flags and examples with the correct review item', () => {
    const batch: AiBatch = { items: [
      { id: 'm', key: 'ready', value: 'Ready', contextVariant: 'male', pluralForm: 'one', example: 'He is ready',
        context: 'Subject', note: 'Person', maxLength: 0, countMessage: true },
      { id: 'f', key: 'ready', value: 'Ready', contextVariant: 'female' },
    ], idMap: new Map() }
    const payload = PayloadSchema.parse(JSON.parse(buildReviewPayload(batch, { config: config(), sourceLocale: 'en', targetLocale: 'fr' },
      new Map([['m', 'Prêt']]), new Map([['m', ['Check gender']]]))))
    expect(payload.items).toEqual([
      { id: 'm', source: 'Ready', translation: 'Prêt', variant: 'male', plural: 'one', example: 'He is ready',
        context: 'Subject', note: 'Person', maxLength: 0, countMessage: true, flags: ['Check gender'] },
      { id: 'f', source: 'Ready', translation: '', variant: 'female' },
    ])
  })
})
