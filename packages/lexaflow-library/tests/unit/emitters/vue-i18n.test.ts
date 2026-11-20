import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { VueI18nEmitter } from '../../../src/emitters/vue-i18n.js'
import type { TranslatedEntry, TranslationEntry } from '../../../src/types/entry.js'

const fixtureDir = join(import.meta.dirname, '../../fixtures')
const expectedOutput = JSON.parse(readFileSync(join(fixtureDir, 'expected-vue-i18n-output.json'), 'utf-8'))

function translated(overrides: Partial<TranslatedEntry> & { baseKey: string; translatedValue: string }): TranslatedEntry {
  return {
    key: overrides.baseKey,
    namespace: 'common',
    value: overrides.translatedValue,
    targetLocale: 'de',
    ...overrides,
  }
}

describe('VueI18nEmitter', () => {
  const emitter = new VueI18nEmitter()

  it('emits simple strings as nested JSON', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'nav.home', translatedValue: 'Startseite' }),
      translated({ baseKey: 'nav.about', translatedValue: 'Über uns' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = JSON.parse(output)

    expect(parsed).toEqual({
      nav: { home: 'Startseite', about: 'Über uns' },
    })
  })

  it('emits with interpolation using {var} syntax', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'greeting', translatedValue: 'Hallo, {name}!' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = JSON.parse(output)

    expect(parsed).toEqual({ greeting: 'Hallo, {name}!' })
  })

  it('emits plural forms as pipe format with correct ordering', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'dashboard.users.count', translatedValue: 'Keine Benutzer', pluralForm: 'zero' }),
      translated({ baseKey: 'dashboard.users.count', translatedValue: '{count} Benutzer', pluralForm: 'one' }),
      translated({ baseKey: 'dashboard.users.count', translatedValue: '{count} Benutzer', pluralForm: 'other' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = JSON.parse(output)

    expect(parsed.dashboard.users.count).toBe('Keine Benutzer | {count} Benutzer | {count} Benutzer')
  })

  it('emits context variants as separate keys', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'friend', translatedValue: 'Freund', contextVariant: 'male' }),
      translated({ baseKey: 'friend', translatedValue: 'Freundin', contextVariant: 'female' }),
      translated({ baseKey: 'friend', translatedValue: 'Freund/in', contextVariant: 'neutral' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = JSON.parse(output)

    expect(parsed.friend.female).toBe('Freundin')
    expect(parsed.friend.male).toBe('Freund')
    expect(parsed.friend.neutral).toBe('Freund/in')
  })

  it('emits flat keys as nested reconstruction', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'dashboard.title', translatedValue: 'Übersicht' }),
      translated({ baseKey: 'dashboard.users.form.name', translatedValue: 'Vollständiger Name' }),
      translated({ baseKey: 'dashboard.users.form.email', translatedValue: 'E-Mail-Adresse' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = JSON.parse(output)

    expect(parsed.dashboard.title).toBe('Übersicht')
    expect(parsed.dashboard.users.form.name).toBe('Vollständiger Name')
    expect(parsed.dashboard.users.form.email).toBe('E-Mail-Adresse')
  })

  it('sorts keys alphabetically', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'z.item', translatedValue: 'Z' }),
      translated({ baseKey: 'a.item', translatedValue: 'A' }),
      translated({ baseKey: 'm.item', translatedValue: 'M' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const keys = Object.keys(JSON.parse(output))

    expect(keys).toEqual(['a', 'm', 'z'])
  })

  it('produces exact fixture output', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'dashboard.title', translatedValue: 'Übersicht' }),
      translated({ baseKey: 'dashboard.users.count', translatedValue: 'Keine Benutzer', pluralForm: 'zero' }),
      translated({ baseKey: 'dashboard.users.count', translatedValue: '{count} Benutzer', pluralForm: 'one' }),
      translated({ baseKey: 'dashboard.users.count', translatedValue: '{count} Benutzer', pluralForm: 'other' }),
      translated({ baseKey: 'dashboard.users.form.name', translatedValue: 'Vollständiger Name' }),
      translated({ baseKey: 'dashboard.users.form.email', translatedValue: 'E-Mail-Adresse' }),
      translated({ baseKey: 'friend', translatedValue: 'Freund' }),
      translated({ baseKey: 'nav.home', translatedValue: 'Startseite' }),
      translated({ baseKey: 'nav.about', translatedValue: 'Über uns' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = JSON.parse(output)

    expect(parsed).toEqual(expectedOutput)
  })

  it('emits merge mode path', () => {
    const path = emitter.getOutputPath('locales', 'de', 'common')
    expect(path).toBe('locales/de.json')
  })

  it('emits separate mode path', () => {
    const separateEmitter = new VueI18nEmitter({ namespaceMode: 'separate' })
    const path = separateEmitter.getOutputPath('locales', 'de', 'common')
    expect(path).toBe('locales/de/common.json')
  })

  it('parse() round-trip: emit → parse → compare entries', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'nav.home', translatedValue: 'Startseite' }),
      translated({ baseKey: 'nav.about', translatedValue: 'Über uns' }),
      translated({ baseKey: 'greeting', translatedValue: 'Hallo!' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = emitter.parse(output, 'de')

    expect(parsed).toHaveLength(3)
    const keys = parsed.map(e => e.key).sort()
    expect(keys).toEqual(['greeting', 'nav.about', 'nav.home'])
    expect(parsed.find(e => e.key === 'nav.home')!.value).toBe('Startseite')
  })

  it('parse() maps plural pipe parts to expected forms', () => {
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

  it('parse() maps legacy source parts when generated forms are expected', () => {
    const expected: TranslationEntry[] = [
      { key: 'items', baseKey: 'items', namespace: 'common', value: 'one', pluralForm: 'one' },
      { key: 'items', baseKey: 'items', namespace: 'common', value: 'other', pluralForm: 'other' },
      { key: 'items', baseKey: 'items', namespace: 'common', value: 'other', pluralForm: 'few', generated: true },
      { key: 'items', baseKey: 'items', namespace: 'common', value: 'other', pluralForm: 'many', generated: true },
    ]

    const parsed = emitter.parse('{"items":"ein Artikel | viele Artikel"}', 'pl', expected)

    expect(parsed.map(entry => [entry.pluralForm, entry.value])).toEqual([
      ['one', 'ein Artikel'],
      ['other', 'viele Artikel'],
    ])
  })

  it('parse() omits a plural key when its part count mismatches', () => {
    const expected: TranslationEntry[] = [
      { key: 'items', baseKey: 'items', namespace: 'common', value: 'one', pluralForm: 'one' },
      { key: 'items', baseKey: 'items', namespace: 'common', value: 'other', pluralForm: 'other' },
    ]

    expect(emitter.parse('{"items":"ein Artikel"}', 'de', expected)).toEqual([])
  })

  it('configurable indent', () => {
    const emitter4 = new VueI18nEmitter({ indent: 4 })
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'hello', translatedValue: 'Hallo' }),
    ]

    const output = emitter4.emit(entries, 'de', 'common')
    expect(output).toContain('    "hello"')
  })

  it('empty entries produce empty object', () => {
    const output = emitter.emit([], 'de', 'common')
    expect(output).toBe('{}\n')
  })
})

describe('VueI18nEmitter.parse', () => {
  it.each(['null', '[]', '"text"'])('rejects a root that is not an object: %s', (content) => {
    expect(() => new VueI18nEmitter().parse(content, 'de')).toThrow('Translation file root must be a JSON object')
  })
})

describe('VueI18nEmitter.getInterpolationConfig', () => {
  it('returns single brace config', () => {
    const emitter = new VueI18nEmitter()
    const config = emitter.getInterpolationConfig()
    expect(config.prefix).toBe('{')
    expect(config.suffix).toBe('}')
  })

  it('escapes literal braces and @ in plain text', () => {
    expect(new VueI18nEmitter().getInterpolationConfig().escapeLiteral?.('a{b}c@d')).toBe("a{'{'}b{'}'}c{'@'}d")
  })

  it('sorts flat keys in code-unit order', () => {
    const flat = new VueI18nEmitter({ flatKeys: true, sortKeys: true })
    const entries = ['a_c', 'a.a', 'a.B'].map(key => translated({ baseKey: key, translatedValue: key }))
    expect(Object.keys(JSON.parse(flat.emit(entries, 'de', 'common')))).toEqual(['a.B', 'a.a', 'a_c'])
  })

  it('sorts nested keys in code-unit order', () => {
    const nested = new VueI18nEmitter({ sortKeys: true })
    const entries = ['a.c', 'a.a', 'a.B', 'B', 'a_c'].map(key => translated({ baseKey: key, translatedValue: key }))
    const parsed: unknown = JSON.parse(nested.emit(entries, 'de', 'common'))
    expect(JSON.stringify(parsed)).toBe('{"B":"B","a":{"B":"a.B","a":"a.a","c":"a.c"},"a_c":"a_c"}')
  })
})
