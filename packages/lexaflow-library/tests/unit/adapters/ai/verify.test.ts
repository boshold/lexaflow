import { describe, expect, it } from 'vitest'
import { verifyItem } from '../../../../src/adapters/ai/verify.js'
import type { TextChecks } from '../../../../src/adapters/ai/verify.js'
import type { EchoOptions } from '../../../../src/core/echo.js'
import type { InterpolationConfig } from '../../../../src/types/config.js'

const interpolation: InterpolationConfig = { prefix: '{{', suffix: '}}' }

function verify(source: string, translation: string, maxLength?: number) {
  return verifyItem({ source, translation, maxLength, interpolation })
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
    const result = verifyItem({ source, translation, interpolation, textChecks })
    return result.ok ? [] : result.failures.map(failure => `${failure.code}: ${failure.reason}`)
  }

  it('rejects mis-decoded characters unless the source has them too', () => {
    expect(failures('The café', 'Das CafĂŠ', checks('de'))).toEqual([
      'encoding: encoding: mis-decoded characters "ĂŠ"; write every character as proper Unicode text',
    ])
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

  it('accepts a word that mixes Latin and Cyrillic letters', () => {
    expect(failures('Chest AxBxC', 'Сундук ЛxМxН', checks('ru'))).toEqual([])
  })
})
