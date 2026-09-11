import { describe, it, expect } from 'vitest'
import { diff, detectDrift } from '../../../src/core/differ.js'
import { hash } from '../../../src/lock/hasher.js'
import type { TranslationEntry } from '../../../src/types/entry.js'
import type { TranslationLock } from '../../../src/lock/manager.js'
import { entryId } from '../../../src/utils/composite-key.js'

function entry(key: string, value: string, namespace = 'common'): TranslationEntry {
  return { key, value, namespace, baseKey: key }
}

function emptyLock(): TranslationLock {
  return { version: 3, generatedAt: '2025-01-01T00:00:00Z', entries: {} }
}

function logWithEntries(
  items: Array<{
    key: string
    namespace: string
    value: string
    pluralForm?: TranslationEntry['pluralForm']
    contextVariant?: TranslationEntry['contextVariant']
    targets?: Record<string, string>
  }>,
): TranslationLock {
  const log = emptyLock()
  for (const item of items) {
    const id = entryId({
      namespace: item.namespace,
      key: item.key,
      pluralForm: item.pluralForm,
      contextVariant: item.contextVariant,
    })
    log.entries[id] = {
      sourceHash: hash(item.value),
      translatedAt: '2025-01-01T00:00:00Z',
      targets: item.targets ?? {},
    }
  }
  return log
}

describe('diff', () => {
  it('all new keys with empty log', () => {
    const entries = [entry('title', 'Hello'), entry('subtitle', 'World')]
    const result = diff(entries, emptyLock(), ['de', 'fr'])

    expect(result.newKeys).toHaveLength(2)
    expect(result.changedKeys).toHaveLength(0)
    expect(result.unchangedKeys).toHaveLength(0)
    expect(result.orphanedKeys).toHaveLength(0)
  })

  it('all unchanged with matching hashes', () => {
    const entries = [entry('title', 'Hello'), entry('subtitle', 'World')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'h1', fr: 'h2' } },
      { key: 'subtitle', namespace: 'common', value: 'World', targets: { de: 'h1', fr: 'h2' } },
    ])

    const result = diff(entries, log, ['de', 'fr'])

    expect(result.newKeys).toHaveLength(0)
    expect(result.changedKeys).toHaveLength(0)
    expect(result.unchangedKeys).toHaveLength(2)
    expect(result.orphanedKeys).toHaveLength(0)
  })

  it('mix of new, changed, unchanged', () => {
    const entries = [
      entry('title', 'Hello'),
      entry('subtitle', 'New World'),  // changed
      entry('footer', 'Footer'),       // new
    ]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'h1' } },
      { key: 'subtitle', namespace: 'common', value: 'World', targets: { de: 'h1' } },
    ])

    const result = diff(entries, log, ['de'])

    expect(result.newKeys).toHaveLength(1)
    expect(result.newKeys[0].key).toBe('footer')
    expect(result.changedKeys).toHaveLength(1)
    expect(result.changedKeys[0].key).toBe('subtitle')
    expect(result.unchangedKeys).toHaveLength(1)
    expect(result.unchangedKeys[0].key).toBe('title')
  })

  it('orphaned key detection', () => {
    const entries = [entry('title', 'Hello')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'h1' } },
      { key: 'removed', namespace: 'common', value: 'Gone', targets: { de: 'h1' } },
    ])

    const result = diff(entries, log, ['de'])

    expect(result.orphanedKeys).toEqual(['common::removed::::'])
  })

  it('per-locale missing: locale present → not missing; locale absent → missing', () => {
    const entries = [entry('title', 'Hello'), entry('subtitle', 'World')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'h1' } },
      { key: 'subtitle', namespace: 'common', value: 'World', targets: { de: 'h1', fr: 'h2' } },
    ])

    const result = diff(entries, log, ['de', 'fr'])

    // title has de but not fr → missing for fr
    expect(result.missingPerLocale.get('de')).toHaveLength(0)
    expect(result.missingPerLocale.get('fr')).toHaveLength(1)
    expect(result.missingPerLocale.get('fr')![0].key).toBe('title')
  })

  it('force mode: all entries in changedKeys', () => {
    const entries = [entry('title', 'Hello'), entry('subtitle', 'World')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'h1' } },
      { key: 'subtitle', namespace: 'common', value: 'World', targets: { de: 'h1' } },
    ])

    const result = diff(entries, log, ['de'], { force: true })

    expect(result.newKeys).toHaveLength(0)
    expect(result.changedKeys).toHaveLength(2)
    expect(result.unchangedKeys).toHaveLength(0)
  })

  it('empty source entries', () => {
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'h1' } },
    ])

    const result = diff([], log, ['de'])

    expect(result.newKeys).toHaveLength(0)
    expect(result.changedKeys).toHaveLength(0)
    expect(result.unchangedKeys).toHaveLength(0)
    expect(result.orphanedKeys).toEqual(['common::title::::'])
  })

  it('new keys do NOT appear in missingPerLocale', () => {
    const entries = [entry('title', 'Hello'), entry('newKey', 'New')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'h1' } },
    ])

    const result = diff(entries, log, ['de'])

    expect(result.newKeys).toHaveLength(1)
    expect(result.newKeys[0].key).toBe('newKey')
    // newKey should NOT be in missingPerLocale since it has no log entry
    expect(result.missingPerLocale.get('de')).toHaveLength(0)
  })

  it('multiple namespaces', () => {
    const entries = [
      entry('title', 'Hello', 'common'),
      entry('title', 'Dashboard', 'admin'),
    ]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'h1' } },
    ])

    const result = diff(entries, log, ['de'])

    expect(result.unchangedKeys).toHaveLength(1)
    expect(result.unchangedKeys[0].namespace).toBe('common')
    expect(result.newKeys).toHaveLength(1)
    expect(result.newKeys[0].namespace).toBe('admin')
  })

  it('marks only the changed plural form', () => {
    const entries: TranslationEntry[] = [
      { ...entry('items', 'one item'), pluralForm: 'one' },
      { ...entry('items', '{{count}} items'), pluralForm: 'other' },
    ]
    const log = logWithEntries([
      { key: 'items', namespace: 'common', pluralForm: 'one', value: 'old one item', targets: { de: 'h1' } },
      { key: 'items', namespace: 'common', pluralForm: 'other', value: '{{count}} items', targets: { de: 'h2' } },
    ])

    const result = diff(entries, log, ['de'])

    expect(result.changedKeys).toEqual([expect.objectContaining({ pluralForm: 'one' })])
    expect(result.unchangedKeys).toEqual([expect.objectContaining({ pluralForm: 'other' })])
  })
})

describe('detectDrift', () => {
  it('no drift when output matches lock hash', () => {

    const entries = [entry('title', 'Hello')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: hash('Hallo') } },
    ])
    const outputs = new Map([['de', new Map([['title', 'Hallo']])]])

    const result = detectDrift(entries, log, ['de'], outputs)
    expect(result.get('de')).toHaveLength(0)
  })

  it('detects drift when output differs from lock hash', () => {

    const entries = [entry('title', 'Hello')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: hash('Hallo') } },
    ])
    const outputs = new Map([['de', new Map([['title', 'Manually edited']])]])

    const result = detectDrift(entries, log, ['de'], outputs)
    expect(result.get('de')).toHaveLength(1)
    expect(result.get('de')![0].key).toBe('title')
  })

  it('detects drift when output file is missing', () => {

    const entries = [entry('title', 'Hello')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: hash('Hallo') } },
    ])
    const outputs = new Map([['de', new Map<string, string>()]])

    const result = detectDrift(entries, log, ['de'], outputs)
    expect(result.get('de')).toHaveLength(1)
  })

  it('skips entries with changed source hash', () => {

    const entries = [entry('title', 'Hello Changed')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: hash('Hallo') } },
    ])
    const outputs = new Map([['de', new Map([['title', 'Manually edited']])]])

    const result = detectDrift(entries, log, ['de'], outputs)
    expect(result.get('de')).toHaveLength(0)
  })
})
