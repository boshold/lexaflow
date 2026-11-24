import { expect, it, vi } from 'vitest'
import { joinForms, verifyItem } from '../../../../src/adapters/ai/verify.js'
import type { AdmissionResult } from '../../../../src/core/checks/admission.js'
import type { ResolvedPluralProfile } from '../../../../src/core/plural-profile.js'

const interpolation = { prefix: '{', suffix: '}' }
const profile: ResolvedPluralProfile = {
  mode: 'cldr', locale: 'en', decimals: 'cldr', forms: 2, categories: ['one', 'other'], leadingZero: false,
}
const count = '<x id="1">count</x>'
const badProfile = { ok: false, failures: [{ code: 'plural_forms', reason: 'plural source does not match its resolved render profile' }] }

it('projects a single source count into multiple targets only for declared count messages', () => {
  const source = `${count} books`
  const translation = `${count} Buch | ${count} Bücher`
  const input = { source, translation, interpolation, pipePluralForms: 2, pipePluralCategories: ['one', 'other'] }
  expect(verifyItem({ ...input, pipePluralCategories: undefined, countMessage: true })).toEqual({ ok: true, text: translation })
  expect(verifyItem(input)).toEqual({ ok: true, text: translation })
  expect(verifyItem({ ...input, countMessage: true })).toEqual({ ok: true, text: translation })
  expect(verifyItem({ ...input, pluralProfile: profile })).toEqual(badProfile)
  expect(verifyItem({ ...input, pluralProfile: profile, source: 'One | Many | Most', countMessage: true })).toEqual(badProfile)
  expect(verifyItem({ ...input, translation: `Buch | ${count} Bücher`, countMessage: true })).toEqual({
    ok: false, failures: [{ code: 'tag_missing', reason: `placeholder ${count} missing` }],
  })
})

it('requires a count message as well as caller permission to accept a single other category', () => {
  expect(verifyItem({
    source: 'one | many', translation: '', interpolation, formCategories: ['one', 'other'],
    forms: [{ category: 'other', text: 'Bücher' }], acceptOneForm: true,
  })).toEqual({ ok: false, failures: [{ code: 'plural_forms',
    reason: 'plural forms: category one missing; return one forms entry for each category (one | other)' }] })
  expect(joinForms([{ category: 'few', text: 'einige' }, { category: 'many', text: 'viele' }], ['one', 'other'], false))
    .toEqual({ failure: { code: 'plural_forms', reason: 'plural forms: category few, many is not a category of the target language; return one forms entry for each category (one | other)' } })
})

it('rejects out-of-range count profiles even when the returned form count matches their expansion', () => {
  for (const forms of [2.5, 8]) {
    const translation = Array.from({ length: forms }, (_, index) => 'Form ' + index).join(' | ')
    expect(verifyItem({ source: 'books', translation, interpolation, countMessage: true,
      pluralProfile: { ...profile, forms } })).toEqual(badProfile)
  }
})

it('compares literal contents and enforces the length of an unmapped answer as one message', () => {
  expect(verifyItem({ source: "Write {'@'}", translation: "Écrire {'#'}", interpolation, protectVueI18nSyntax: true })).toEqual({
    ok: false, failures: [{ code: 'literal', reason: "literal {'#'} is not in the source; write braces and other characters as plain text, without {'…'} escapes" }],
  })
  expect(verifyItem({ source: 'Label', translation: 'A | B', interpolation, maxLength: 3 })).toEqual({
    ok: false, failures: [{ code: 'max_length', reason: 'text is 5 characters, limit is 3' }],
  })
})

it('retries admission only for a permitted encoding repair that changed the text', () => {
  const refuse = (code: string): AdmissionResult => ({ ok: false, code, disposition: 'retry', reason: code,
    failures: [{ code, reason: code, disposition: 'retry' }] })
  for (const [translation, code, encoding] of [['Grüße', 'encoding', true], ['GrÃ¼ße', 'quotes', true], ['GrÃ¼ße', 'encoding', false]] as const) {
    const admit = vi.fn(() => refuse(code))
    expect(verifyItem({ source: 'Greetings', translation, interpolation, admit,
      textChecks: { targetLocale: 'de', encoding, script: false, allow: [] },
    })).toEqual({ ok: false, failures: [{ code, reason: code }] })
    expect(admit.mock.calls).toHaveLength(1)
  }
})

it('identifies the first source occurrence when a target plural is missing a repeated placeholder', () => {
  const later = '<x id="7">count</x>'
  expect(verifyItem({
    source: `${count} book | ${later} books`, translation: `${count} książka | książki | ${later} książek`,
    interpolation, pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'],
  })).toEqual({ ok: false, failures: [{ code: 'tag_missing', reason: `placeholder ${count} missing` }] })
})

it('splits named plural answers only at separators outside Vue literals and protected tokens', () => {
  const literal = "{'|'}"
  const token = '<x id="8">a|b</x>'
  const single = `Une ${literal} ${token}`
  const multiple = `Autres ${literal} ${token}`
  expect(verifyItem({
    source: `One ${literal} ${token} | Others ${literal} ${token}`, translation: '', interpolation, protectVueI18nSyntax: true,
    pluralProfile: profile, formCategories: ['one', 'other'],
    forms: [{ category: 'other', text: multiple }, { category: 'one', text: single }],
  })).toEqual({ ok: true, text: single + ' | ' + multiple })
})

it('checks a collapsed answer against each source branch even without a target profile or explicit form count', () => {
  const source = `${count} book | ${count} books`
  const common = { source, interpolation, countMessage: true, acceptOneForm: true }
  expect(verifyItem({ ...common, translation: `Bücher: ${count}` })).toEqual({ ok: true, text: `Bücher: ${count}` })
  const different = '<x id="2">total</x>'
  const translation = `${count} Eintrag | ${different} Einträge`
  expect(verifyItem({ ...common, source: `${count} entry | ${different} entries`, translation, pipePluralForms: 2 }))
    .toEqual({ ok: true, text: translation })
  const expanded = `${count} Buch | ${count} Bücher | ${count} Bücher`
  expect(verifyItem({ ...common, translation: expanded, pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'] }))
    .toEqual({ ok: true, text: expanded })
})

it('treats a form index as scalar only for a resolved profile with a single source branch', () => {
  const item = { source: 'one | many', translation: 'eins | viele', interpolation, pluralFormIndex: 0, pipePluralForms: 2 }
  expect(verifyItem(item)).toEqual({ ok: true, text: item.translation })
  expect(verifyItem({ ...item, pluralProfile: profile })).toEqual(badProfile)
})
