import { describe, expect, it } from 'vitest'
import { joinForms, textAdmission, verifyItem } from '../../../../src/adapters/ai/verify.js'
import type { TextChecks, VerifyItemInput } from '../../../../src/adapters/ai/verify.js'
import type { EchoOptions } from '../../../../src/core/echo.js'
import type { ResolvedPluralProfile } from '../../../../src/core/plural-profile.js'
import type { InterpolationConfig } from '../../../../src/types/config.js'
import type { ModelForms } from '../../../../src/adapters/ai/response.js'

const interpolation: InterpolationConfig = { prefix: '{{', suffix: '}}' }

const englishProfile: ResolvedPluralProfile = {
  mode: 'cldr', locale: 'en', decimals: 'cldr', forms: 2, categories: ['one', 'other'], leadingZero: false,
}

function verify(source: string, translation: string, maxLength?: number) {
  return verifyItem({ source, translation, maxLength, interpolation })
}

/** The adapter's fallback admission, with the qa settings the text checks stand for */
function admitted(input: VerifyItemInput): VerifyItemInput {
  const checks = input.textChecks
  if (checks === undefined) return input
  const severity = Object.fromEntries((['encoding', 'script', 'quotes', 'invisible'] as const).filter(check => checks[check] !== true).map(check => [check, 'off' as const]))
  return { ...input, admit: text => textAdmission(input.source, text, checks.targetLocale, { severity, script: { allow: [...checks.allow ?? []] } }) }
}

describe('AI translation verifier', () => {
  it.each([
    {
      name: 'missing placeholder',
      source: 'Hello <x id="1">name</x>',
      translation: 'Hallo',
      code: 'tag_missing',
      reason: 'placeholder <x id="1">name</x> missing',
    },
    {
      name: 'extra placeholder',
      source: 'Hello',
      translation: 'Hallo <x id="1">name</x>',
      code: 'tag_extra',
      reason: 'placeholder <x id="1">name</x> extra',
    },
    {
      name: 'malformed tag',
      source: 'Hello <x id="1">name</x>',
      translation: 'Hallo <x id="1">name',
      code: 'tag_leftover',
      reason: 'unexpected tag-like sequence <x id="1">',
    },
    {
      name: 'missing linked message',
      source: 'Open $t(menu.settings)',
      translation: 'Einstellungen öffnen',
      code: 'linked_message',
      reason: 'linked message $t(menu.settings) missing',
    },
    {
      name: 'empty translation',
      source: 'Hello',
      translation: '  ',
      code: 'empty',
      reason: 'text is empty',
    },
    {
      name: 'maximum length',
      source: 'Hello',
      translation: 'Hallo Welt',
      maxLength: 5,
      code: 'max_length',
      reason: 'text is 10 characters, limit is 5',
    },
  ])('reports $name', ({ source, translation, maxLength, code, reason }) => {
    const result = verify(source, translation, maxLength)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failures).toContainEqual({ code, reason })
  })

  it('repairs changed names when the tag id multiset matches', () => {
    expect(verify(
      '<x id="1">count</x> items for <x id="2">name</x>',
      '<x id="2">person</x> hat <x id="1">amount</x> Elemente',
    )).toEqual({
      ok: true,
      text: '<x id="2">name</x> hat <x id="1">count</x> Elemente',
    })
  })

  it('checks placeholder multiplicity', () => {
    const result = verify(
      '<x id="1">name</x> and <x id="1">name</x>',
      '<x id="1">name</x>',
    )

    expect(result).toEqual({
      ok: false,
      failures: [{ code: 'tag_missing', reason: 'placeholder <x id="1">name</x> missing' }],
    })
  })

  it('allows HTML-like sequences already present in the source', () => {
    expect(verify('Click <strong>now</strong>', 'Klicke <strong>jetzt</strong>'))
      .toEqual({ ok: true, text: 'Klicke <strong>jetzt</strong>' })
  })

  it('accepts ordinary source and translation without tags', () => {
    expect(verify('Hello world', 'Hallo Welt')).toEqual({ ok: true, text: 'Hallo Welt' })
  })

  it('compares linked messages as multisets', () => {
    const result = verify('$t(item) and $t(item)', '$t(item)')

    expect(result).toEqual({
      ok: false,
      failures: [{ code: 'linked_message', reason: 'linked message $t(item) missing' }],
    })
  })

  it('measures maxLength after detokenizing repaired placeholders', () => {
    expect(verify('<x id="1">name</x>', '<x id="1">person</x>', 8))
      .toEqual({ ok: true, text: '<x id="1">name</x>' })
    expect(verify('<x id="1">name</x>', '<x id="1">person</x>', 7))
      .toEqual({
        ok: false,
        failures: [{ code: 'max_length', reason: 'text is 8 characters, limit is 7' }],
      })
    expect(verify('Name', ' Name ', 4)).toMatchObject({ ok: false, failures: [{ code: 'max_length' }] })
  })
})

describe('AI translation verifier with protected vue-i18n tokens', () => {
  it('fails when a protected literal token is dropped', () => {
    const result = verify("Mail an max<x id=\"1\">{'@'}</x>example.com", 'Write to max@example.com')
    expect(result).toEqual({
      ok: false,
      failures: [{ code: 'tag_missing', reason: "placeholder <x id=\"1\">{'@'}</x> missing" }],
    })
  })

  it('restores the raw text of a protected token the model changed', () => {
    const result = verify('Willkommen bei <x id="1">@:{\'product_name\'}</x>', 'Welcome to <x id="1">@:{\'productName\'}</x>')
    expect(result).toEqual({ ok: true, text: 'Welcome to <x id="1">@:{\'product_name\'}</x>' })
  })
})

describe('AI translation verifier with pipe plurals', () => {
  const source = '<x id="1">count</x> Notiz | <x id="2">count</x> Notizen'

  it('rejects a translation with a different number of plural forms', () => {
    const result = verifyItem({
      source: 'Gabel | Gabeln',
      translation: 'Plik | Pliki | Plików',
      pipePluralForms: 2,
      interpolation,
    })
    expect(result).toEqual({
      ok: false,
      failures: [{ code: 'plural_forms', reason: 'plural forms: expected 2 forms separated by " | ", got 3' }],
    })
  })

  it('accepts the same number of forms with any spacing', () => {
    const result = verifyItem({
      source,
      translation: '<x id="1">count</x> odpověď|<x id="2">count</x> odpovědi',
      pipePluralForms: 2,
      interpolation,
    })
    expect(result).toEqual({ ok: true, text: '<x id="1">count</x> odpověď|<x id="2">count</x> odpovědi' })
  })

  it('collapses equal forms of a one-form label and accepts them', () => {
    const source = 'Loans (<x id="1">count</x>)'
    expect(verifyItem({ source, translation: 'Půjčky (<x id="1">count</x>) | Půjčky (<x id="1">count</x>) | Půjčky (<x id="1">count</x>)', pipePluralForms: 1, interpolation }))
      .toEqual({ ok: true, text: 'Půjčky (<x id="1">count</x>)', collapsedForms: true })
  })

  it('keeps rejecting different forms of a one-form label', () => {
    const result = verifyItem({ source: 'Loans (<x id="1">count</x>)', translation: 'Půjčka (<x id="1">count</x>) | Půjčky (<x id="1">count</x>)', pipePluralForms: 1, interpolation })
    expect(result.ok).toBe(false)
  })

  it('rejects a pipe in the translation of a value that is not a plural', () => {
    expect(verifyItem({ source: 'A', translation: 'A | B', pipePluralForms: 1, interpolation })).toEqual({
      ok: false,
      failures: [{ code: 'plural_forms', reason: 'plural forms: source is not a plural, translation must not contain "|"' }],
    })
    expect(verifyItem({ source: 'A', translation: 'B', pipePluralForms: 1, interpolation }).ok).toBe(true)
  })

  it('does not count pipes when no form count is given', () => {
    expect(verifyItem({ source: 'A', translation: 'A | B', interpolation }).ok).toBe(true)
  })
})

describe('count review category collapse', () => {
  it('accepts the explicit lone-other collapse when the override omits other', () => {
    expect(verifyItem({
      source: 'Total: <x id="1">count</x>', translation: '',
      forms: [{ category: 'other', text: 'Suma: <x id="1">count</x>' }],
      formCategories: ['one', 'few', 'many'], pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'],
      countMessage: true, acceptOneForm: true, interpolation,
    })).toEqual({ ok: true, text: 'Suma: <x id="1">count</x>' })
  })

  const refused: Array<{ name: string; forms: ModelForms; oneFormValid: boolean }> = [
    { name: 'ordinary translation', forms: [{ category: 'other', text: 'Suma' }], oneFormValid: false },
    { name: 'unknown zero', forms: [{ category: 'zero', text: 'Suma' }], oneFormValid: true },
    { name: 'mixed categories', forms: [{ category: 'other', text: 'Suma' }, { category: 'one', text: 'Suma' }], oneFormValid: true },
    { name: 'duplicate other', forms: [{ category: 'other', text: 'Suma' }, { category: 'other', text: 'Suma' }], oneFormValid: true },
    { name: 'blank form', forms: [{ category: 'other', text: ' ' }], oneFormValid: true },
    { name: 'piped form', forms: [{ category: 'other', text: 'Suma | Suma' }], oneFormValid: true },
  ]
  it.each(refused)('refuses $name', ({ forms, oneFormValid }) => {
    expect(joinForms(forms, ['one', 'few', 'many'], oneFormValid)).toHaveProperty('failure.code', 'plural_forms')
  })

  it('does not allow collapse to remove the count token', () => {
    const result = verifyItem({
      source: 'Total: <x id="1">count</x>', translation: '',
      forms: [{ category: 'other', text: 'Suma' }], formCategories: ['one', 'few', 'many'],
      pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'], countMessage: true, acceptOneForm: true, interpolation,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failures).toContainEqual(expect.objectContaining({ code: 'tag_missing' }))
  })
})

describe('proven plural slot token safety', () => {
  function scalar(translation: string, pluralFormIndex: number, overrides: Partial<Parameters<typeof verifyItem>[0]> = {}) {
    return verifyItem({
      source: '<x id="1">count</x> items for <x id="2">name</x>', translation,
      pluralProfile: englishProfile, countVariables: ['count'], pluralFormIndex, interpolation, ...overrides,
    })
  }

  it('allows complete count omission only in a formally proven singleton scalar slot', () => {
    expect(scalar('One item for <x id="2">name</x>', 0)).toEqual({ ok: true, text: 'One item for <x id="2">name</x>' })
    expect(scalar('Items for <x id="2">name</x>', 1).ok).toBe(false)
    expect(scalar('One item', 0).ok).toBe(false)
    expect(scalar('<x id="1">count</x> items', 0).ok).toBe(false)
  })

  it('does not prove unknown, recurring, final or collapsed slots', () => {
    for (const pluralProfile of [
      { ...englishProfile, locale: 'ru' },
      { ...englishProfile, locale: 'lv', categories: ['zero', 'other'], leadingZero: true },
      { ...englishProfile, mode: 'source' },
      { ...englishProfile, categories: ['other', 'one'] },
    ] satisfies ResolvedPluralProfile[]) {
      expect(scalar('One item for <x id="2">name</x>', 0, { pluralProfile }).ok).toBe(false)
    }
    expect(scalar('One item for <x id="2">name</x>', 0, { pluralProfile: undefined }).ok).toBe(false)
    expect(scalar('One item for <x id="2">name</x>', 0, { countVariables: undefined }).ok).toBe(false)
    expect(scalar('One item for <x id="2">name</x>', 1, { pluralProfile: { ...englishProfile, categories: ['other', 'one'] } }).ok).toBe(false)
    expect(verifyItem({
      source: '<x id="1">count</x> items', translation: 'Some items',
      countMessage: true, acceptOneForm: true, pipePluralForms: 2, pipePluralCategories: ['one', 'other'],
      pluralProfile: englishProfile, countVariables: ['count'], interpolation,
    }).ok).toBe(false)
  })

  it.each(['en', 'de', 'cs', 'sk'])('uses the formal singleton proof for %s', (locale) => {
    const pluralProfile: ResolvedPluralProfile = locale === 'cs' || locale === 'sk'
      ? { ...englishProfile, locale, forms: 4, categories: ['one', 'few', 'many', 'other'] }
      : { ...englishProfile, locale }
    expect(scalar('One item for <x id="2">name</x>', 0, { pluralProfile }).ok).toBe(true)
  })

  it('allows only Arabic zero/one/two singleton slots', () => {
    const pluralProfile: ResolvedPluralProfile = { ...englishProfile, locale: 'ar', forms: 6, categories: ['zero', 'one', 'two', 'few', 'many', 'other'], leadingZero: true }
    for (const index of [0, 1, 2]) expect(scalar('Items for <x id="2">name</x>', index, { pluralProfile }).ok).toBe(true)
    for (const index of [3, 4, 5]) expect(scalar('Items for <x id="2">name</x>', index, { pluralProfile }).ok).toBe(false)
  })

  it('proves an explicit extra zero slot without making fractional fallback optional', () => {
    const input = {
      source: '<x id="1">count</x> items | <x id="2">count</x> items | <x id="3">count</x> items',
      pipePluralForms: 3, pipePluralCategories: ['zero', 'one', 'other'], pluralProfile: englishProfile,
      countVariables: ['count'], interpolation,
    }
    expect(verifyItem({ ...input, translation: 'No items | One item | <x id="3">count</x> items' }).ok).toBe(true)
    expect(verifyItem({ ...input, translation: 'No items | One item | Some items' }).ok).toBe(false)
  })

  it('never treats protected literals or links as count placeholders', () => {
    for (const name of ["{'count'}", '@:count']) {
      expect(verifyItem({
        source: `<x id="1">${name}</x>`, translation: 'One', pluralProfile: englishProfile,
        pluralFormIndex: 0, countVariables: [name], interpolation,
      }).ok).toBe(false)
    }
  })

  it('rejects partial removal of repeated count tokens and ordinary multiplicity changes', () => {
    expect(scalar('<x id="1">count</x> items for <x id="2">name</x>', 0, {
      source: '<x id="1">count</x> <x id="1">count</x> items for <x id="2">name</x>',
    }).ok).toBe(false)
    expect(scalar('One item for <x id="2">name</x>', 0, {
      source: '<x id="1">count</x> items for <x id="2">name</x> and <x id="2">name</x>',
    }).ok).toBe(false)
  })

  it('checks every target form and repairs cloned token IDs without losing multiplicity', () => {
    const input = {
      source: '<x id="1">count</x> for <x id="2">name</x> <x id="3">name</x> | <x id="4">count</x> for <x id="5">name</x> <x id="6">name</x>',
      pipePluralForms: 2, pipePluralCategories: ['one', 'other'], pluralProfile: englishProfile,
      countVariables: ['count'], interpolation,
    }
    expect(verifyItem({ ...input, translation: 'One for <x id="2">name</x> <x id="3">name</x> | <x id="4">count</x> for <x id="5">name</x> <x id="6">name</x>' }).ok).toBe(true)
    expect(verifyItem({ ...input, translation: 'One for <x id="2">name</x> | <x id="4">count</x> for <x id="5">name</x> <x id="6">name</x>' }).ok).toBe(false)
    expect(verifyItem({ ...input, translation: 'One for <x id="2">name</x> <x id="3">name</x> | Many for <x id="5">name</x> <x id="6">name</x>' }).ok).toBe(false)
  })

  it('preserves per-form literal and linked-message parity during count collapse', () => {
    const input = {
      source: '<x id="1">count</x> <x id="2">@:{\'unit\'}</x> <x id="3">{\'@\'}</x> | <x id="4">count</x> <x id="5">@:{\'unit\'}</x> <x id="6">{\'@\'}</x>',
      countMessage: true, acceptOneForm: true, pipePluralForms: 2, pipePluralCategories: ['one', 'other'],
      pluralProfile: englishProfile, countVariables: ['count'], protectVueI18nSyntax: true, interpolation,
    }
    expect(verifyItem({ ...input, translation: '<x id="1">count</x> <x id="2">@:{\'unit\'}</x> <x id="3">{\'@\'}</x>' }).ok).toBe(true)
    expect(verifyItem({ ...input, pluralProfile: undefined, translation: '<x id="1">count</x> <x id="2">@:{\'unit\'}</x> <x id="3">{\'@\'}</x>' }).ok).toBe(true)
    expect(verifyItem({ ...input, translation: '<x id="1">count</x> <x id="2">@:{\'other\'}</x> <x id="3">{\'@\'}</x>' })).toMatchObject({ ok: true })
    expect(verifyItem({ ...input, translation: '<x id="1">count</x> <x id="3">{\'@\'}</x>' }).ok).toBe(false)
  })

  it('preserves raw links and literals per projected form during count collapse', () => {
    const input = {
      source: "<x id=\"1\">count</x> $t(unit) {'@'} | <x id=\"2\">count</x> $t(unit) {'@'}",
      countMessage: true, acceptOneForm: true, pipePluralForms: 2, pipePluralCategories: ['one', 'other'],
      pluralProfile: englishProfile, countVariables: ['count'], protectVueI18nSyntax: true, interpolation,
    }
    expect(verifyItem({ ...input, translation: "<x id=\"1\">count</x> $t(unit) {'@'}" }).ok).toBe(true)
    expect(verifyItem({ ...input, pluralProfile: undefined, translation: "<x id=\"1\">count</x> $t(unit) {'@'}" }).ok).toBe(true)
    expect(verifyItem({ ...input, translation: "<x id=\"1\">count</x> $t(other) {'@'}" }).ok).toBe(false)
    expect(verifyItem({ ...input, translation: '<x id="1">count</x> $t(unit)' }).ok).toBe(false)
  })

  it('keeps common per-form multiplicity strict even without singleton proof metadata', () => {
    const input = {
      source: '<x id="1">count</x> <x id="2">count</x> | <x id="3">count</x> <x id="4">count</x>',
      pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'], interpolation,
    }
    expect(verifyItem({ ...input, translation: '<x id="1">count</x> | <x id="3">count</x> | <x id="3">count</x>' }).ok).toBe(false)
    expect(verifyItem({ ...input, translation: '<x id="1">count</x> <x id="2">count</x> | <x id="3">count</x> <x id="4">count</x> | <x id="3">count</x> <x id="4">count</x>' }).ok).toBe(true)
  })

  it('refuses moving tokens or links between unambiguously mapped forms without profile metadata', () => {
    expect(verifyItem({
      source: '<x id="1">name</x> and <x id="2">name</x> | Nobody',
      translation: '<x id="1">name</x> | <x id="2">name</x>', pipePluralForms: 2, interpolation,
    }).ok).toBe(false)
    expect(verifyItem({ source: '$t(one) | $t(other)', translation: '$t(other) | $t(one)', pipePluralForms: 2, interpolation }).ok).toBe(false)
  })

  it('maps unprojected source forms and checks markup in each added form', () => {
    const pluralProfile: ResolvedPluralProfile = {
      mode: 'cldr', locale: 'pl', decimals: 'last', forms: 3, categories: ['one', 'few', 'many'], leadingZero: false, sourceFormIndices: [0, 1, 1],
    }
    const input = {
      source: '<b><x id="1">count</x> item</b> | <b><x id="2">count</x> items</b>',
      pluralProfile, countVariables: ['count'], pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'], interpolation,
    }
    expect(verifyItem({ ...input, translation: '<b><x id="1">count</x> rzecz</b> | <b><x id="2">count</x> rzeczy</b> | <b><x id="2">count</x> rzeczy</b>' }).ok).toBe(true)
    expect(verifyItem({ ...input, translation: '<b><x id="1">count</x> rzecz</b> | <b><x id="2">count</x> rzeczy</b> | <strong><x id="2">count</x> rzeczy</strong>' }).ok).toBe(false)
  })

  it('measures each proven form against its length limit', () => {
    const input = { source: 'item | items', pluralProfile: englishProfile, pipePluralForms: 2, interpolation, maxLength: 4 }
    expect(verifyItem({ ...input, translation: 'One | Many' }).ok).toBe(true)
    expect(verifyItem({ ...input, translation: 'One | Several' })).toMatchObject({ ok: false, failures: [{ code: 'max_length' }] })
  })
})

describe('AI translation verifier with vue-i18n literals', () => {
  function verifyVue(source: string, translation: string, protectVueI18nSyntax = true) {
    return verifyItem({ source, translation, interpolation: { prefix: '{', suffix: '}' }, protectVueI18nSyntax })
  }

  it('rejects a literal in plain text that the tokenized source does not have', () => {
    expect(verifyVue('Rad | Räder', "{'{'}count{'}'} den | {'{'}count{'}'} dny")).toEqual({
      ok: false,
      failures: [
        { code: 'literal', reason: "literal {'{'} is not in the source; write braces and other characters as plain text, without {'…'} escapes" },
        { code: 'literal', reason: "literal {'}'} is not in the source; write braces and other characters as plain text, without {'…'} escapes" },
        { code: 'literal', reason: "literal {'{'} is not in the source; write braces and other characters as plain text, without {'…'} escapes" },
        { code: 'literal', reason: "literal {'}'} is not in the source; write braces and other characters as plain text, without {'…'} escapes" },
      ],
    })
  })

  it('accepts literals that are protected tokens of the source', () => {
    expect(verifyVue('Mail an max<x id="1">{\'@\'}</x>example.com', 'Write to max<x id="1">{\'@\'}</x>example.com'))
      .toEqual({ ok: true, text: 'Write to max<x id="1">{\'@\'}</x>example.com' })
  })

  it('does not check literals without vue-i18n syntax protection', () => {
    expect(verifyVue('Tag', "{'{'}Tag{'}'}", false).ok).toBe(true)
  })
})

describe('AI translation verifier with CLDR pipe plural categories', () => {
  it('names the expected categories in the failure', () => {
    const result = verifyItem({
      source: 'Gabel | Gabeln',
      translation: 'Plik | Pliki',
      pipePluralForms: 3,
      pipePluralCategories: ['one', 'few', 'many'],
      interpolation,
    })
    expect(result).toEqual({
      ok: false,
      failures: [{ code: 'plural_forms', reason: 'plural forms: expected 3 forms (one | few | many) separated by " | ", got 2' }],
    })
  })

  function verifyCldr(source: string, translation: string, categories = ['one', 'few', 'many']) {
    return verifyItem({ source, translation, pipePluralForms: categories.length, pipePluralCategories: categories, interpolation })
  }

  it('accepts a placeholder repeated in the added forms', () => {
    const source = '<x id="1">count</x> Auftrag | <x id="2">count</x> Aufträge'
    expect(verifyCldr(source, '<x id="1">count</x> zamówienie | <x id="2">count</x> zamówienia | <x id="2">count</x> zamówień'))
      .toEqual({ ok: true, text: '<x id="1">count</x> zamówienie | <x id="2">count</x> zamówienia | <x id="2">count</x> zamówień' })
    // the model may reuse one id for every form
    expect(verifyCldr(source, '<x id="1">count</x> zamówienie | <x id="1">count</x> zamówienia | <x id="1">count</x> zamówień').ok).toBe(true)
  })

  it('accepts a placeholder that the source has only in its last form', () => {
    expect(verifyCldr(
      'basierend auf 1 Auftrag | basierend auf <x id="1">count</x> Aufträgen',
      'na základě 1 zakázky | na základě <x id="1">count</x> zakázek | na základě <x id="1">count</x> zakázek',
      ['one', 'few', 'other'],
    ).ok).toBe(true)
  })

  it('accepts two placeholders repeated per form and repairs their names', () => {
    const source = '<x id="1">revenue</x> (<x id="2">offerCount</x> Auftrag) | <x id="3">revenue</x> (<x id="4">offerCount</x> Aufträge)'
    expect(verifyCldr(source, '<x id="1">revenue</x> (<x id="2">offerCount</x> заказ) | <x id="3">revenue</x> (<x id="4">offerCount</x> заказа) | <x id="3">Revenue</x> (<x id="4">offerCount</x> заказов)'))
      .toEqual({ ok: true, text: '<x id="1">revenue</x> (<x id="2">offerCount</x> заказ) | <x id="3">revenue</x> (<x id="4">offerCount</x> заказа) | <x id="3">revenue</x> (<x id="4">offerCount</x> заказов)' })
  })

  it('maps a new id with the name of a source placeholder to the last source id of that name', () => {
    expect(verifyCldr('<x id="1">count</x> Auftrag | <x id="2">count</x> Aufträge', '<x id="1">count</x> zamówienie | <x id="2">count</x> zamówienia | <x id="3">count</x> zamówień'))
      .toEqual({ ok: true, text: '<x id="1">count</x> zamówienie | <x id="2">count</x> zamówienia | <x id="2">count</x> zamówień' })
  })

  it('still rejects unknown placeholders and a placeholder missing from every form', () => {
    const source = '<x id="1">count</x> Auftrag | <x id="2">count</x> Aufträge'
    expect(verifyCldr(source, '<x id="1">count</x> zamówienie | <x id="2">count</x> zamówienia | <x id="3">total</x> zamówień')).toEqual({
      ok: false,
      failures: [{ code: 'tag_extra', reason: 'placeholder <x id="3">total</x> extra' }],
    })
    expect(verifyCldr('<x id="1">revenue</x> (<x id="2">offerCount</x> Auftrag) | <x id="3">revenue</x> (<x id="4">offerCount</x> Aufträge)', '<x id="1">revenue</x> | <x id="3">revenue</x> | <x id="3">revenue</x>')).toEqual({
      ok: false,
      failures: [{ code: 'tag_missing', reason: 'placeholder <x id="2">offerCount</x> missing' }],
    })
  })

  it('keeps exact token matching without CLDR categories', () => {
    expect(verify('<x id="1">count</x> Auftrag | <x id="2">count</x> Aufträge', '<x id="1">count</x> order | <x id="1">count</x> orders').ok).toBe(false)
  })
})

describe('AI translation verifier echo check', () => {
  const echo: Omit<EchoOptions, 'rawSource'> = { sourceLocale: 'de', targetLocale: 'es', threshold: 0.8, allowlist: [], glossary: {} }

  function verifyEcho(source: string, translation: string, overrides: Partial<EchoOptions> = {}) {
    return verifyItem({ source, translation, interpolation, echo: { ...echo, rawSource: source, ...overrides } })
  }

  it('rejects the source text returned unchanged, placeholders and tags aside', () => {
    expect(verifyEcho('<x id="1">count</x> Dateien hochladen', '<x id="1">count</x>  dateien hochladen')).toEqual({
      ok: false,
      failures: [{ code: 'echo', reason: 'echo: the translation repeats the source text; translate it into es unless it is a name, code, unit or loanword that is identical in es; then return it unchanged' }],
    })
    expect(verifyEcho('<b>Lieferung</b> bearbeiten', '<b>lieferung</b> bearbeiten')).toMatchObject({ ok: false, failures: [{ code: 'echo' }] })
  })

  it('rejects a near echo with the share of unchanged words', () => {
    expect(verifyEcho('Die Lieferung des Krans wurde heute storniert.', 'Die Lieferung des Kranes wurde heute storniert.')).toEqual({
      ok: false,
      failures: [{ code: 'echo', reason: 'echo: 80% of the source words are unchanged; translate the whole text into es unless it is a name, code, unit or loanword that is identical in es; then return it unchanged' }],
    })
  })

  it('accepts translations, short values and allowlisted raw sources', () => {
    expect(verifyEcho('Lieferung bearbeiten', 'Modificar el envío')).toEqual({ ok: true, text: 'Modificar el envío' })
    expect(verifyEcho('OK', 'OK').ok).toBe(true)
    expect(verifyEcho('<x id="1">count</x> Datei', '<x id="1">count</x> Datei', { rawSource: '{{count}} Datei', allowlist: ['{{count}} Datei'] }).ok).toBe(true)
  })

  it('skips the check without echo options', () => {
    expect(verify('Lieferung bearbeiten', 'Lieferung bearbeiten').ok).toBe(true)
  })
})

describe('AI translation verifier encoding and script checks', () => {
  const checks = (targetLocale: string, overrides: Partial<TextChecks> = {}): TextChecks => ({ targetLocale, encoding: true, script: true, allow: [], ...overrides })
  const failures = (source: string, translation: string, textChecks: TextChecks): string[] => {
    const result = verifyItem(admitted({ source, translation, interpolation, textChecks }))
    return result.ok ? [] : result.failures.map(failure => `${failure.code}: ${failure.reason}`)
  }

  it('rejects mis-decoded characters unless the source has them too', () => {
    expect(failures('The café', 'Das Caf\uFFFD', checks('de'))).toEqual([
      'encoding: encoding: mis-decoded characters "\uFFFD"; write every character as proper Unicode text',
    ])
    expect(verifyItem(admitted({ source: 'The shelf', translation: 'Das BÃ¼cherregal', interpolation, textChecks: checks('de') }))).toEqual({ ok: true, text: 'Das Bücherregal', repairedEncoding: true })
    // "é" is no letter of the German alphabet: not repaired, retried
    expect(verifyItem(admitted({ source: 'The café', translation: 'Das CafĂ©', interpolation, textChecks: checks('de') })).ok).toBe(false)
    // "ĂŠ" reads as "Ê" through windows-1250 and "é" through iso-8859-2: not repaired, retried
    expect(verifyItem(admitted({ source: 'The café', translation: 'Das CafĂŠ', interpolation, textChecks: checks('de') })).ok).toBe(false)
    expect(failures('Тихий доРјик', 'Тихий доРјик', checks('ru'))).toEqual([])
    expect(failures('The café', 'Das CafĂŠ', checks('de', { encoding: false }))).toEqual([])
    expect(failures('Once more', 'ÎNCĂ\u00A0O DATĂ', checks('ro'))).toEqual([])
    expect(failures('In the house and in the garden', 'В\u00A0доме и В\u00A0саду.', checks('ru'))).toEqual([])
  })

  it('rejects only certain findings in the locale\'s own code page', () => {
    expect(failures('Give', 'Р”Р°Р№', checks('ru'))).toEqual([
      'encoding: encoding: mis-decoded characters "Р°"; write every character as proper Unicode text',
    ])
    expect(failures('A dash', 'Тире вЂ” здесь', checks('ru'))).toHaveLength(1)
    expect(failures('Letters', 'Ξ±Ξ²Ξ³', checks('el'))).toHaveLength(1)
    for (const text of ['ЗАМІРІРІ', 'РЃР¶ в тумане', 'приРІет', 'Тихое Рѕзеро и широкое Рїоле.']) {
      expect(failures('Some text', text, checks(text.includes('І') ? 'uk' : 'ru'))).toEqual([])
    }
  })

  it('rejects letters of a foreign script that are neither in the source nor allowed', () => {
    expect(failures('A ripe pear', 'Zralá hruška 梨', checks('cs'))).toEqual([
      'script: script: letters of a script cs does not use (梨); write the text in the script of cs',
    ])
    expect(failures('Kyoto (京都)', 'Kioto (京都)', checks('de'))).toEqual([])
    expect(failures('The angle of the roof', 'Dachwinkel α', checks('de', { allow: ['α'] }))).toEqual([])
    expect(failures('A <x id="1">名前</x> pear', 'Hruška <x id="1">名前</x>', checks('cs'))).toEqual([])
    expect(failures('A ripe pear', 'Zralá hruška 梨', checks('cs', { script: false }))).toEqual([])
  })

  it('rejects UTF-8 read as a Mac code page, but not letters outside the alphabet', () => {
    expect(failures('Open the café', 'Caf√© √∂ffnen', checks('de'))).toEqual([
      'encoding: encoding: mis-decoded characters "√©"; write every character as proper Unicode text',
    ])
    expect(failures('Light', 'ńĪŇüńĪk', checks('tr'))).toHaveLength(1)
    expect(failures('The street', 'Die StraƟe', checks('de'))).toEqual([])
    expect(failures('The master', 'Le maÃŪtre', checks('fr'))).toEqual([])
  })

  it('accepts a word that mixes Latin and Cyrillic letters', () => {
    expect(failures('Chest AxBxC', 'Сундук ЛxМxН', checks('ru'))).toEqual([])
  })
})
