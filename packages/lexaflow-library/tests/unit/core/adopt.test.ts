import { describe, it, expect } from 'vitest'
import { adoptLock } from '../../../src/core/adopt.js'
import { hash } from '../../../src/lock/hasher.js'
import { entryId } from '../../../src/utils/composite-key.js'
import type { TranslationLock } from '../../../src/lock/manager.js'
import type { TranslationEntry } from '../../../src/types/entry.js'

function entry(key: string, value: string): TranslationEntry {
  return { key, value, namespace: 'common', baseKey: key }
}

function lockWith(entries: TranslationLock['entries'] = {}): TranslationLock {
  return { version: 4, entries }
}

const greeting = entry('greeting', 'Hallo')
const save = entry('save', 'Speichern')
const id = (e: TranslationEntry) => entryId(e)

function outputs(locale: string, values: Record<string, string>): Map<string, Map<string, string>> {
  return new Map([[locale, new Map(Object.entries(values).map(([key, value]) => [id(entry(key, '')), value]))]])
}

describe('adoptLock', () => {
  it('creates entries for every output value when there is no lock', () => {
    const lock = lockWith()
    const result = adoptLock(new Map([['en', [greeting, save]]]), lock, outputs('en', { greeting: 'Hi there', save: 'Save' }))

    expect(result.locales).toEqual([{ locale: 'en', adopted: 2, handEdited: 0, unchanged: 0, missing: 0 }])
    expect(result.changed).toBe(true)
    expect(lock.entries[id(greeting)]).toMatchObject({ sourceHash: hash('Hallo'), targets: { en: hash('Hi there') } })
    expect(lock.entries[id(save)]).toMatchObject({ sourceHash: hash('Speichern'), targets: { en: hash('Save') } })
  })

  it('does not mark values adopted onto an empty lock (baseline)', () => {
    const lock = lockWith()
    adoptLock(new Map([['en', [greeting]]]), lock, outputs('en', { greeting: 'Hi there' }))

    expect(lock.entries[id(greeting)]).toEqual({ sourceHash: hash('Hallo'), targets: { en: hash('Hi there') } })
  })

  it('does not mark a locale that had no recorded target', () => {
    const lock = lockWith({ [id(greeting)]: { sourceHash: hash('Hallo'), targets: { es: hash('Hola') } } })
    const result = adoptLock(new Map([['en', [greeting]]]), lock, outputs('en', { greeting: 'Hi' }))

    expect(result.locales[0]).toMatchObject({ adopted: 1, handEdited: 0 })
    expect(lock.entries[id(greeting)]!.adopted).toBeUndefined()
  })

  it('writes no timestamps', () => {
    const lock = lockWith({ [id(greeting)]: { sourceHash: hash('Hallo'), targets: { en: hash('Hello') } } })
    adoptLock(new Map([['en', [greeting]]]), lock, outputs('en', { greeting: 'Hey' }))

    expect(Object.keys(lock.entries[id(greeting)]!).sort()).toEqual(['adopted', 'sourceHash', 'targets'])
  })

  it('adopts a hand-edited value whose hash differs from the lock', () => {
    const lock = lockWith({
      [id(greeting)]: { sourceHash: hash('Hallo'), targets: { en: hash('Hello'), es: hash('Hola') } },
    })
    const result = adoptLock(new Map([['en', [greeting]]]), lock, outputs('en', { greeting: 'Hey' }))

    expect(result.locales[0]).toMatchObject({ adopted: 1, handEdited: 1, unchanged: 0 })
    expect(result.cleared).toBe(0)
    expect(lock.entries[id(greeting)]!.targets).toEqual({ en: hash('Hey'), es: hash('Hola') })
    expect(lock.entries[id(greeting)]!.adopted).toEqual(['en'])
  })

  it('keeps existing markers of other locales and of unchanged values', () => {
    const lock = lockWith({
      [id(greeting)]: { sourceHash: hash('Hallo'), targets: { en: hash('Hello'), es: hash('Holi') }, adopted: ['es'] },
    })
    adoptLock(new Map([['en', [greeting]], ['es', [greeting]]]), lock, new Map([
      ['en', new Map([[id(greeting), 'Hey']])],
      ['es', new Map([[id(greeting), 'Holi']])],
    ]))

    expect(lock.entries[id(greeting)]!.adopted?.sort()).toEqual(['en', 'es'])
  })

  it('drops markers when adopting moves the source hash', () => {
    const lock = lockWith({
      [id(greeting)]: { sourceHash: hash('Hallo alt'), targets: { en: hash('Hello'), es: hash('Holi') }, adopted: ['es'] },
    })
    adoptLock(new Map([['en', [greeting]]]), lock, outputs('en', { greeting: 'Hi' }))

    expect(lock.entries[id(greeting)]).toEqual({ sourceHash: hash('Hallo'), targets: { en: hash('Hi') }, adopted: ['en'] })
  })

  it('leaves an untouched value alone when its source changed', () => {
    const before = { sourceHash: hash('Hallo alt'), targets: { en: hash('Hello') } }
    const lock = lockWith({ [id(greeting)]: { ...before, targets: { ...before.targets } } })
    const result = adoptLock(new Map([['en', [greeting]]]), lock, outputs('en', { greeting: 'Hello' }))

    expect(result.locales[0]).toMatchObject({ adopted: 0, unchanged: 1 })
    expect(result.changed).toBe(false)
    expect(lock.entries[id(greeting)]).toEqual(before)
  })

  it('does not touch keys without a value in the output', () => {
    const existing = { sourceHash: hash('Speichern'), targets: { es: hash('Guardar') } }
    const lock = lockWith({ [id(save)]: existing })
    const result = adoptLock(new Map([['en', [greeting, save]]]), lock, outputs('en', {}))

    expect(result.locales[0]).toEqual({ locale: 'en', adopted: 0, handEdited: 0, unchanged: 0, missing: 2 })
    expect(lock.entries[id(greeting)]).toBeUndefined()
    expect(lock.entries[id(save)]).toBe(existing)
  })

  it('clears other locales when adopting moves the source hash', () => {
    const lock = lockWith({
      [id(greeting)]: {
        sourceHash: hash('Hallo alt'),
       
        targets: { en: hash('Hello'), es: hash('Hola'), fr: hash('Salut') },
      },
    })
    const result = adoptLock(new Map([['en', [greeting]]]), lock, outputs('en', { greeting: 'Hi' }))

    expect(result.cleared).toBe(2)
    expect(lock.entries[id(greeting)]).toMatchObject({ sourceHash: hash('Hallo'), targets: { en: hash('Hi') } })
  })

  it('decides every locale against the original lock, independent of order', () => {
    const lock = lockWith({
      [id(greeting)]: {
        sourceHash: hash('Hallo alt'),
       
        targets: { en: hash('Hello'), es: hash('Hola') },
      },
    })
    const outputsByLocale = new Map([
      ['en', new Map([[id(greeting), 'Hi']])],
      ['es', new Map([[id(greeting), 'Hola']])],
    ])
    const result = adoptLock(new Map([['en', [greeting]], ['es', [greeting]]]), lock, outputsByLocale)

    expect(result.locales).toEqual([
      { locale: 'en', adopted: 1, handEdited: 1, unchanged: 0, missing: 0 },
      { locale: 'es', adopted: 0, handEdited: 0, unchanged: 1, missing: 0 },
    ])
    // es was untouched while the source changed, so it must be retranslated
    expect(lock.entries[id(greeting)]!.targets).toEqual({ en: hash('Hi') })
  })
})
