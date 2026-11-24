import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { AiBatchItem } from '../../../../src/adapters/ai/batcher.js'
import { answerFormFactor, responseShape, buildReviewInstructions, buildReviewPayload, buildUserPayload, FIXED_VARIABLE_RULE, ONE_FORM_RULE, REVIEW_CATEGORY_RULE } from '../../../../src/adapters/ai/prompt.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import { verifyItem } from '../../../../src/adapters/ai/verify.js'
import type { AdmissionResult } from '../../../../src/core/checks/admission.js'
import type { ResolvedPluralProfile } from '../../../../src/core/plural-profile.js'

const config = AiConfigSchema.parse({ provider: 'google', apiKey: 'test', review: 'flagged' })
const context = { config, sourceLocale: 'en', targetLocale: 'es' }
const reviewSchema = z.object({
  categoryRule: z.string().optional(),
  variableRule: z.string().optional(),
  items: z.array(z.object({
    translation: z.string(), example: z.string().optional(), countMessage: z.boolean().optional(),
    flags: z.array(z.string()).optional(), fixedVariables: z.array(z.string()).optional(),
  })),
})

it('includes review rules for the affected locale and flags only the identified item', () => {
  const count = '<x id="1">count</x>'
  const total = '<x id="2">total</x>'
  const items: AiBatchItem[] = [
    { id: 'a', key: 'save', value: 'Save' },
    { id: 'b', key: 'progress', value: `${count} of ${total} | ${count} of ${total}`,
      countMessage: true, pipePluralForms: 2, pipePluralCategories: ['one', 'other'], example: '2 of 10' },
  ]
  const flags = new Map([['b', ['glossary', 'quotes']]])
  const review = (entries: AiBatchItem[], targetLocale: string) => reviewSchema.parse(JSON.parse(
    buildReviewPayload({ items: entries, idMap: new Map() }, { ...context, targetLocale }, new Map([['a', 'Guardar']]), flags),
  ))
  const limited = review(items, 'es')
  expect(limited).toEqual({
    categoryRule: REVIEW_CATEGORY_RULE, variableRule: FIXED_VARIABLE_RULE,
    items: [{ translation: 'Guardar' }, {
      translation: '', example: '2 of 10', countMessage: true, flags: ['glossary', 'quotes'], fixedVariables: ['total'],
    }],
  })
  expect(REVIEW_CATEGORY_RULE).toContain('only exception is one entry other for every count')
  expect(review(items, 'de').categoryRule).toBeUndefined()
  expect(review(items.slice(0, 1), 'es').variableRule).toBeUndefined()
  expect(buildReviewInstructions(config)).toContain('Check each flag')
})

it('requests meaning verification only for a present constraint and when enabled', () => {
  const items: AiBatchItem[] = [
    { id: 'deadline', key: 'notice', value: 'Submit by 08:05.' },
    { id: 'plain', key: 'save', value: 'Save' },
  ]
  const schema = z.object({ items: z.array(z.object({ id: z.string(), checkMeaning: z.string().optional() })) })
  const read = (reviewMeaning: boolean) => schema.parse(JSON.parse(buildReviewPayload(
    { items, idMap: new Map() }, { ...context, config: { ...config, reviewMeaning } }, new Map(),
  ))).items
  expect(read(true)).toEqual([{ id: 'deadline', checkMeaning: 'deadline' }, { id: 'plain' }])
  expect(read(false)).toEqual([{ id: 'deadline' }, { id: 'plain' }])
})

it('authorizes only count placeholders in the source branch mapped to a singleton target form', () => {
  const profile: ResolvedPluralProfile = {
    mode: 'cldr', locale: 'ar', decimals: 'cldr', forms: 6, leadingZero: true,
    categories: ['zero', 'one', 'two', 'few', 'many', 'other'], sourceFormIndices: [1, 0, 1, 1, 1, 1],
  }
  const item: AiBatchItem = {
    id: 'books', key: 'books', value: '<x id="1">single</x> book | <x id="2">many</x> <x id="3">@link</x> <x id="4">unit!</x> books',
    countVariables: ['single', 'many', 'absent', '@link', 'unit!'], pluralProfile: profile,
  }
  const schema = z.object({ items: z.array(z.object({
    optionalCountForms: z.array(z.object({ index: z.number(), variables: z.array(z.string()) })).optional(),
  })) })
  const optional = (entry: AiBatchItem) => schema.parse(JSON.parse(
    buildUserPayload({ items: [entry], idMap: new Map() }, { ...context, targetLocale: 'ar' }),
  )).items[0]?.optionalCountForms
  expect(optional(item)).toEqual([
    { index: 0, variables: ['many'] }, { index: 1, variables: ['single'] }, { index: 2, variables: ['many'] },
  ])
  expect(optional({ ...item, pluralProfile: { ...profile, sourceFormIndices: undefined } })).toBeUndefined()
  expect(optional({ ...item, value: '<x id="2">many</x> books', pipePluralForms: 1, pluralFormIndex: 2 })).toEqual([
    { index: 2, variables: ['many'] },
  ])
})

it('uses a plural response for a mixed batch and scales the estimate only for additional forms', () => {
  const plural = { pipePluralForms: 2, pipePluralCategories: ['one', 'other'] } satisfies Partial<AiBatchItem>
  expect(responseShape('translation', [{}, plural], 'de')).toEqual({ name: 'translation-plural', plural: true })
  expect(answerFormFactor({ value: 'one | many', pipePluralForms: 3 })).toBe(1.5)
  expect(answerFormFactor({ value: 'one | many', pipePluralForms: 1 })).toBe(1)
})

it('preserves an entire one-form source when its mapping selects no source branch', () => {
  const item: AiBatchItem = {
    id: 'books', key: 'books', value: '  Books  ', pipePluralForms: 1,
    pluralProfile: { mode: 'cldr', locale: 'ja', decimals: 'last', forms: 1, categories: ['other'], leadingZero: false, sourceFormIndices: [0] },
  }
  const text = (entry: AiBatchItem) => z.object({ items: z.array(z.object({ text: z.string() })) }).parse(JSON.parse(
    buildUserPayload({ items: [entry], idMap: new Map() }, { ...context, targetLocale: 'ja' }),
  )).items[0]?.text
  expect(text(item)).toBe('  Books  ')
  expect(text({ ...item, value: '  One | Many  ', pluralProfile: { ...item.pluralProfile!, sourceFormIndices: [2] } })).toBe('  One | Many  ')
})

it('reports a repeated unknown placeholder once across plural forms', () => {
  const known = '<x id="1">count</x>'
  const unknown = '<x id="2">total</x>'
  expect(verifyItem({
    source: `${known} book | ${known} books`, translation: `${unknown} Buch | ${unknown} Bücher | ${unknown} Bücher`,
    pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'], interpolation: { prefix: '{', suffix: '}' },
  })).toEqual({ ok: false, failures: [
    { code: 'tag_extra', reason: `placeholder ${unknown} extra` },
    { code: 'tag_missing', reason: `placeholder ${known} missing` },
  ] })
})

it('preserves the source placeholder while repairing an answer flagged for both encoding and script', () => {
  const name = '<x id="1">name</x>'
  const result = verifyItem({
    source: `Thanks, ${name}`, translation: `GrÃ¼ße, ${name}`, interpolation: { prefix: '{{', suffix: '}}' },
    textChecks: { targetLocale: 'de', encoding: true, script: true, allow: [] },
    admit(text) {
      if (!text.includes('Ã')) return { ok: true }
      return {
        ok: false, code: 'encoding', reason: 'bad characters', disposition: 'retry',
        failures: [{ code: 'encoding', reason: 'bad characters', disposition: 'retry' },
          { code: 'script', reason: 'unexpected characters', disposition: 'retry' }],
      }
    },
  })
  expect(result).toEqual({ ok: true, text: `Grüße, ${name}`, repairedEncoding: true })
})

it('preserves invisible separators when invisible-character cleanup is disabled', () => {
  const source = 'Two words'
  const translation = 'Deux\u200bmots'
  expect(verifyItem({ source, translation, interpolation: { prefix: '{', suffix: '}' },
    textChecks: { targetLocale: 'fr', encoding: true, invisible: false, script: false, allow: [] },
  })).toEqual({ ok: true, text: translation })
})

it('names only ordinary variables when the count placeholder occurs in a count message', () => {
  const value = '<x id="1">count</x> of <x id="2">total</x> <x id="3">@link</x> <x id="4">unit!</x>'
  const base = { id: 'a', key: 'progress', value, countVariables: ['count'] }
  const build = (item: AiBatchItem) => reviewSchema.parse(JSON.parse(
    buildReviewPayload({ items: [item], idMap: new Map() }, context, new Map()),
  ))
  const count = build({ ...base, countMessage: true })
  expect(count.items[0]?.fixedVariables).toEqual(['total'])
  expect(count.variableRule).toBe(FIXED_VARIABLE_RULE)
  for (const item of [base, { ...base, countMessage: true, countVariables: ['n'] }]) {
    const plain = build(item)
    expect(plain.items[0]?.fixedVariables).toBeUndefined()
    expect(plain.variableRule).toBeUndefined()
  }
})

it('keeps a one-form message scalar beside a structured plural item', () => {
  const items: AiBatchItem[] = [
    { id: 'save', key: 'save', value: 'Save', pipePluralForms: 1 },
    { id: 'book', key: 'book', value: 'One book', pluralForm: 'one' },
  ]
  const schema = z.object({
    formRule: z.string(), pluralForms: z.array(z.string()),
    items: z.array(z.object({ id: z.string(), pipeForms: z.number().optional(), plural: z.string().optional() })),
  })
  const build = (targetPluralForms?: Array<'one' | 'other'>) => schema.parse(JSON.parse(
    buildUserPayload({ items, idMap: new Map() }, { ...context, targetPluralForms }),
  ))
  expect(build(['one', 'other'])).toEqual({
    formRule: ONE_FORM_RULE, pluralForms: ['one', 'other'],
    items: [{ id: 'save', pipeForms: 1 }, { id: 'book', plural: 'one' }],
  })
  expect(build().pluralForms).toEqual([])
  expect(ONE_FORM_RULE).toContain('return it once')
})

it('keeps all authored source branches of a pipe plural and permits count omission only in its singleton branch', () => {
  const value = '<x id="1">count</x> book | <x id="2">total</x> books'
  const item: AiBatchItem = {
    id: 'books', key: 'books', value, pipePluralForms: 2, countVariables: ['count'],
    pluralProfile: { mode: 'cldr', locale: 'en', forms: 2, decimals: 'cldr', leadingZero: false, categories: ['one', 'other'] },
  }
  const build = (entry: AiBatchItem) => z.object({ items: z.array(z.object({
    text: z.string(), optionalCountForms: z.array(z.object({ index: z.number(), variables: z.array(z.string()) })).optional(),
  })) }).parse(JSON.parse(buildUserPayload({ items: [entry], idMap: new Map() }, context))).items[0]
  expect(build(item)).toEqual({ text: value, optionalCountForms: [{ index: 0, variables: ['count'] }] })
  expect(build({ ...item, countVariables: undefined })).toEqual({ text: value })
  expect(build({ ...item, pipePluralForms: 1 })).toEqual({ text: value })
  expect(build({ ...item, pluralProfile: { ...item.pluralProfile!, sourceFormIndices: [1] } })?.text).toBe(value)
})

it('returns the first admission failure without retrying unchanged named forms', () => {
  const admit = vi.fn((): AdmissionResult => ({
    ok: false, code: 'encoding', reason: 'unexpected encoding', disposition: 'retry',
    failures: [{ code: 'encoding', reason: 'unexpected encoding', disposition: 'retry' }],
  }))
  expect(verifyItem({
    source: 'A book | Books', translation: '', interpolation: { prefix: '{', suffix: '}' },
    formCategories: ['one', 'other'], forms: [{ category: 'one', text: 'Ein Buch' }, { category: 'other', text: 'Bücher' }],
    textChecks: { encoding: true, targetLocale: 'de', script: false, allow: [] }, admit,
  })).toEqual({ ok: false, failures: [{ code: 'encoding', reason: 'unexpected encoding' }] })
  expect(admit).toHaveBeenCalledTimes(1)
})
