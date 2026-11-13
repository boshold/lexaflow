import { describe, expect, it } from 'vitest'
import { verifyItem } from '../../../../src/adapters/ai/verify.js'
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
    const result = verify('Willkommen im <x id="1">@:{\'app_name\'}</x>', 'Welcome to <x id="1">@:{\'appName\'}</x>')
    expect(result).toEqual({ ok: true, text: 'Welcome to <x id="1">@:{\'app_name\'}</x>' })
  })
})
