import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { I18nextEmitter } from '../../../src/emitters/i18next.js'
import type { TranslatedEntry } from '../../../src/types/entry.js'

const fixtureDir = join(import.meta.dirname, '../../fixtures')
const expectedOutput = JSON.parse(readFileSync(join(fixtureDir, 'expected-i18next-output.json'), 'utf-8'))

function translated(overrides: Partial<TranslatedEntry> & { baseKey: string; translatedValue: string }): TranslatedEntry {
  return {
    key: overrides.baseKey,
    namespace: 'common',
    value: overrides.translatedValue,
    targetLocale: 'de',
    ...overrides,
  }
}

describe('I18nextEmitter', () => {
  const emitter = new I18nextEmitter()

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

  it('emits with interpolation using {{var}} syntax', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'greeting', translatedValue: 'Hallo, {{name}}!' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    expect(JSON.parse(output)).toEqual({ greeting: 'Hallo, {{name}}!' })
  })

  it('emits plural forms with _suffix format', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'items', translatedValue: 'Keine Artikel', pluralForm: 'zero' }),
      translated({ baseKey: 'items', translatedValue: '{{count}} Artikel', pluralForm: 'one' }),
      translated({ baseKey: 'items', translatedValue: '{{count}} Artikel', pluralForm: 'other' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = JSON.parse(output)

    expect(parsed).toEqual({
      items_zero: 'Keine Artikel',
      items_one: '{{count}} Artikel',
      items_other: '{{count}} Artikel',
    })
  })

  it('emits context variants with _suffix format', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'friend', translatedValue: 'Freund', contextVariant: 'male' }),
      translated({ baseKey: 'friend', translatedValue: 'Freundin', contextVariant: 'female' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = JSON.parse(output)

    expect(parsed).toEqual({
      friend_female: 'Freundin',
      friend_male: 'Freund',
    })
  })

  it('emits variant + plural combo with _variant_plural ordering', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'friend', translatedValue: 'ein Freund', contextVariant: 'male', pluralForm: 'one' }),
      translated({ baseKey: 'friend', translatedValue: 'Freunde', contextVariant: 'male', pluralForm: 'other' }),
      translated({ baseKey: 'friend', translatedValue: 'eine Freundin', contextVariant: 'female', pluralForm: 'one' }),
      translated({ baseKey: 'friend', translatedValue: 'Freundinnen', contextVariant: 'female', pluralForm: 'other' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = JSON.parse(output)

    expect(parsed).toEqual({
      friend_female_one: 'eine Freundin',
      friend_female_other: 'Freundinnen',
      friend_male_one: 'ein Freund',
      friend_male_other: 'Freunde',
    })
  })

  it('emits flat keys as nested reconstruction', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'dashboard.title', translatedValue: 'Übersicht' }),
      translated({ baseKey: 'dashboard.users.form.name', translatedValue: 'Vollständiger Name' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const parsed = JSON.parse(output)

    expect(parsed.dashboard.title).toBe('Übersicht')
    expect(parsed.dashboard.users.form.name).toBe('Vollständiger Name')
  })

  it('sorts keys alphabetically', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'z.item', translatedValue: 'Z' }),
      translated({ baseKey: 'a.item', translatedValue: 'A' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    const keys = Object.keys(JSON.parse(output))
    expect(keys).toEqual(['a', 'z'])
  })

  it('produces exact fixture output', () => {
    const entries: TranslatedEntry[] = [
      translated({ baseKey: 'dashboard.title', translatedValue: 'Übersicht' }),
      translated({ baseKey: 'dashboard.users.count', translatedValue: 'Keine Benutzer', pluralForm: 'zero' }),
      translated({ baseKey: 'dashboard.users.count', translatedValue: '{{count}} Benutzer', pluralForm: 'one' }),
      translated({ baseKey: 'dashboard.users.count', translatedValue: '{{count}} Benutzer', pluralForm: 'other' }),
      translated({ baseKey: 'dashboard.users.form.name', translatedValue: 'Vollständiger Name' }),
      translated({ baseKey: 'dashboard.users.form.email', translatedValue: 'E-Mail-Adresse' }),
      translated({ baseKey: 'friend', translatedValue: 'Freund' }),
      translated({ baseKey: 'friend', translatedValue: 'Freund', contextVariant: 'male' }),
      translated({ baseKey: 'friend', translatedValue: 'Freundin', contextVariant: 'female' }),
      translated({ baseKey: 'nav.home', translatedValue: 'Startseite' }),
      translated({ baseKey: 'nav.about', translatedValue: 'Über uns' }),
    ]

    const output = emitter.emit(entries, 'de', 'common')
    expect(JSON.parse(output)).toEqual(expectedOutput)
  })

  it('emits merge and separate mode paths', () => {
    expect(emitter.getOutputPath('locales', 'de', 'common')).toBe('locales/de.json')

    const separateEmitter = new I18nextEmitter({ namespaceMode: 'separate' })
    expect(separateEmitter.getOutputPath('locales', 'de', 'common')).toBe('locales/de/common.json')
  })

  it('parse() round-trip: emit → parse → compare entries', () => {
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

  it.each(['null', '[]', '"text"'])('parse() rejects a root that is not an object: %s', (content) => {
    expect(() => new I18nextEmitter().parse(content, 'de')).toThrow('Translation file root must be a JSON object')
  })

  it('parse() detects plural suffixes and reconstructs pluralForm', () => {
    const input = JSON.stringify({
      items_zero: 'No items',
      items_one: '{{count}} item',
      items_other: '{{count}} items',
      friend_male: 'boyfriend',
      friend_female_one: 'one girlfriend',
      friend_female_other: 'girlfriends',
    })

    const parsed = emitter.parse(input, 'en')

    const itemsZero = parsed.find(e => e.key === 'items_zero')!
    expect(itemsZero.baseKey).toBe('items')
    expect(itemsZero.pluralForm).toBe('zero')

    const friendMale = parsed.find(e => e.key === 'friend_male')!
    expect(friendMale.baseKey).toBe('friend')
    expect(friendMale.contextVariant).toBe('male')
    expect(friendMale.pluralForm).toBeUndefined()

    const friendFemaleOne = parsed.find(e => e.key === 'friend_female_one')!
    expect(friendFemaleOne.baseKey).toBe('friend')
    expect(friendFemaleOne.contextVariant).toBe('female')
    expect(friendFemaleOne.pluralForm).toBe('one')
  })
})

describe('I18nextEmitter.getInterpolationConfig', () => {
  it('returns double brace config', () => {
    const emitter = new I18nextEmitter()
    const config = emitter.getInterpolationConfig()
    expect(config.prefix).toBe('{{')
    expect(config.suffix).toBe('}}')
  })
})
