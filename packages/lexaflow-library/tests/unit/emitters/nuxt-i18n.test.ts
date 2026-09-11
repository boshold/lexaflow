import { describe, it, expect } from 'vitest'
import { NuxtI18nEmitter } from '../../../src/emitters/nuxt-i18n.js'
import { VueI18nEmitter } from '../../../src/emitters/vue-i18n.js'
import { I18nextEmitter } from '../../../src/emitters/i18next.js'
import { resolveEmitter } from '../../../src/emitters/registry.js'
import type { TranslatedEntry, TranslationEntry } from '../../../src/types/entry.js'

function translated(overrides: Partial<TranslatedEntry> & { baseKey: string; translatedValue: string }): TranslatedEntry {
  return {
    key: overrides.baseKey,
    namespace: 'common',
    value: overrides.translatedValue,
    targetLocale: 'de',
    ...overrides,
  }
}

describe('NuxtI18nEmitter', () => {
  const emitter = new NuxtI18nEmitter()

  it('emits simple strings as exact JSON', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'nav.home', translatedValue: 'Startseite' }),
      translated({ baseKey: 'nav.about', translatedValue: 'Über uns' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    expect(JSON.parse(output)).toEqual({
      nav: { about: 'Über uns', home: 'Startseite' },
    })
  })

  it('emits plurals in pipe format', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'items', translatedValue: 'Kein Artikel', pluralForm: 'zero' }),
      translated({ baseKey: 'items', translatedValue: '{count} Artikel', pluralForm: 'one' }),
      translated({ baseKey: 'items', translatedValue: '{count} Artikel', pluralForm: 'other' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    expect(JSON.parse(output)).toEqual({
      items: 'Kein Artikel | {count} Artikel | {count} Artikel',
    })
  })

  it('emits interpolation with {var} format', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'greeting', translatedValue: 'Hallo, {name}!' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    expect(JSON.parse(output)).toEqual({ greeting: 'Hallo, {name}!' })
  })

  it('output path: separate mode (default)', () => {
    const path = emitter.getOutputPath('locales', 'de', 'common')
    expect(path).toBe('locales/de/common.json')
  })

  it('output path: merge mode', () => {
    const mergeEmitter = new NuxtI18nEmitter({ namespaceMode: 'merge' })
    const path = mergeEmitter.getOutputPath('locales', 'de', 'common')
    expect(path).toBe('locales/de.json')
  })

  it('parse() round-trip', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'nav.home', translatedValue: 'Startseite' }),
      translated({ baseKey: 'greeting', translatedValue: 'Hallo!' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = emitter.parse(output, 'de')

    expect(parsed).toHaveLength(2)
    const keys = parsed.map(e => e.key).sort()
    expect(keys).toEqual(['greeting', 'nav.home'])
    expect(parsed.find(e => e.key === 'nav.home')!.value).toBe('Startseite')
  })

  it('parse() maps plural pipe parts through the vue-i18n delegate', () => {
    const expected: TranslationEntry[] = [
      { key: 'items', baseKey: 'items', namespace: 'common', value: 'one', pluralForm: 'one' },
      { key: 'items', baseKey: 'items', namespace: 'common', value: 'other', pluralForm: 'other' },
    ]

    const parsed = emitter.parse('{"items":"ein Artikel | viele Artikel"}', 'de', expected)

    expect(parsed.map((entry) => [entry.pluralForm, entry.value])).toEqual([
      ['one', 'ein Artikel'],
      ['other', 'viele Artikel'],
    ])
  })

  it('flatKeys: true produces flat output', () => {
    const flatEmitter = new NuxtI18nEmitter({ flatKeys: true })
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'nav.home', translatedValue: 'Startseite' }),
      translated({ baseKey: 'nav.about', translatedValue: 'Über uns' }),
    ]

    const output = flatEmitter.emit(entries, 'de', 'common')
    expect(JSON.parse(output)).toEqual({
      'nav.about': 'Über uns',
      'nav.home': 'Startseite',
    })
  })
})

describe('resolveEmitter', () => {
  it('"vue-i18n" → VueI18nEmitter', () => {
    const emitter = resolveEmitter('vue-i18n')
    expect(emitter).toBeInstanceOf(VueI18nEmitter)
    expect(emitter.name).toBe('vue-i18n')
  })

  it('"i18next" → I18nextEmitter', () => {
    const emitter = resolveEmitter('i18next')
    expect(emitter).toBeInstanceOf(I18nextEmitter)
    expect(emitter.name).toBe('i18next')
  })

  it('"nuxt-i18n" → NuxtI18nEmitter', () => {
    const emitter = resolveEmitter('nuxt-i18n')
    expect(emitter).toBeInstanceOf(NuxtI18nEmitter)
    expect(emitter.name).toBe('nuxt-i18n')
  })

  it('unknown format → error with supported formats', () => {
    expect(() => resolveEmitter('unknown')).toThrow(
      'Unknown output format "unknown". Supported formats: vue-i18n, i18next, nuxt-i18n',
    )
  })
})
