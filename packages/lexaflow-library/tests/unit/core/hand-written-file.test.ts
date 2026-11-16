import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readHandWrittenFiles } from '../../../src/core/hand-written-file.js'
import { I18nextEmitter } from '../../../src/emitters/i18next.js'
import { VueI18nEmitter } from '../../../src/emitters/vue-i18n.js'
import type { OutputEmitter } from '../../../src/types/emitter.js'
import type { TranslationEntry } from '../../../src/types/entry.js'
import { entryId } from '../../../src/utils/composite-key.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const ENTRIES: TranslationEntry[] = [
  { namespace: 'app', key: 'save', baseKey: 'save', value: 'Speichern' },
  { namespace: 'app', key: 'files', baseKey: 'files', value: '{count} Datei', pluralForm: 'one' },
  { namespace: 'app', key: 'files', baseKey: 'files', value: '{count} Dateien', pluralForm: 'other' },
  { namespace: 'app', key: 'friend', baseKey: 'friend', value: 'Freund' },
  { namespace: 'app', key: 'friend', baseKey: 'friend', value: 'Freund', contextVariant: 'male' },
  { namespace: 'app', key: 'friend', baseKey: 'friend', value: 'Freundin', contextVariant: 'female' },
  { namespace: 'admin', key: 'nav.home', baseKey: 'nav.home', value: 'Start' },
  { namespace: 'admin', key: 'nav.m1z', baseKey: 'nav.m1z', value: 'Marker im Schlüssel' },
]

/** One emit per entry, as before the single emit */
function reference(emitter: OutputEmitter, entries: readonly TranslationEntry[]): Map<string, string[][]> {
  const leaves = (value: unknown, prefix: string[] = []): string[][] => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return [prefix]
    return Object.entries(value).flatMap(([key, child]) => leaves(child, [...prefix, key]))
  }
  return new Map(entries.map(entry => [entryId(entry), leaves(JSON.parse(emitter.emit([{ ...entry, translatedValue: 'x', targetLocale: 'en' }], 'en', entry.namespace)))]))
}

describe('readHandWrittenFiles paths', () => {
  it.each<[string, OutputEmitter]>([
    ['vue-i18n merged', new VueI18nEmitter({ namespaceMode: 'merge' })],
    ['vue-i18n flat keys', new VueI18nEmitter({ namespaceMode: 'merge', flatKeys: true })],
    ['vue-i18n separate', new VueI18nEmitter({ namespaceMode: 'separate' })],
    ['i18next', new I18nextEmitter({ namespaceMode: 'merge' })],
  ])('match one emit per entry (%s)', (_name, emitter) => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-paths-'))
    dirs.push(dir)
    const { paths } = readHandWrittenFiles(emitter, dir, 'en', ENTRIES, new Map())
    const expected = reference(emitter, ENTRIES)
    expect(new Map([...paths].map(([id, list]) => [id, list.map(path => [...path])]))).toEqual(expected)
  })
})
