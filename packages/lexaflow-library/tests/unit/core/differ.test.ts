import { describe, it, expect } from 'vitest'
import { diff } from '../../../src/core/differ.js'
import { hash } from '../../../src/log/hasher.js'
import type { TranslationEntry } from '../../../src/types/entry.js'
import type { TranslationLog } from '../../../src/log/manager.js'

function entry(key: string, value: string, namespace = 'common'): TranslationEntry {
  return { key, value, namespace, baseKey: key }
}

function emptyLog(): TranslationLog {
  return { version: 1, generatedAt: '2025-01-01T00:00:00Z', entries: {} }
}

function logWithEntries(
  items: Array<{ key: string; namespace: string; value: string; targets?: Record<string, string> }>,
): TranslationLog {
  const log = emptyLog()
  for (const item of items) {
    const ck = `${item.namespace}::${item.key}`
    const targets: Record<string, { hash: string; value: string }> = {}
    if (item.targets) {
      for (const [locale, val] of Object.entries(item.targets)) {
        targets[locale] = { hash: hash(val), value: val }
      }
    }
    log.entries[ck] = {
      sourceHash: hash(item.value),
      translatedAt: '2025-01-01T00:00:00Z',
      targets,
    }
  }
  return log
}

describe('diff', () => {
  it('all new keys with empty log', () => {
    const entries = [entry('title', 'Hello'), entry('subtitle', 'World')]
    const result = diff(entries, emptyLog(), ['de', 'fr'])

    expect(result.newKeys).toHaveLength(2)
    expect(result.changedKeys).toHaveLength(0)
    expect(result.unchangedKeys).toHaveLength(0)
    expect(result.orphanedKeys).toHaveLength(0)
  })

  it('all unchanged with matching hashes', () => {
    const entries = [entry('title', 'Hello'), entry('subtitle', 'World')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'Hallo', fr: 'Bonjour' } },
      { key: 'subtitle', namespace: 'common', value: 'World', targets: { de: 'Welt', fr: 'Monde' } },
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
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'Hallo' } },
      { key: 'subtitle', namespace: 'common', value: 'World', targets: { de: 'Welt' } },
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
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'Hallo' } },
      { key: 'removed', namespace: 'common', value: 'Gone', targets: { de: 'Weg' } },
    ])

    const result = diff(entries, log, ['de'])

    expect(result.orphanedKeys).toEqual(['common::removed'])
  })

  it('per-locale missing: locale present → not missing; locale absent → missing', () => {
    const entries = [entry('title', 'Hello'), entry('subtitle', 'World')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'Hallo' } },
      { key: 'subtitle', namespace: 'common', value: 'World', targets: { de: 'Welt', fr: 'Monde' } },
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
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'Hallo' } },
      { key: 'subtitle', namespace: 'common', value: 'World', targets: { de: 'Welt' } },
    ])

    const result = diff(entries, log, ['de'], { force: true })

    expect(result.newKeys).toHaveLength(0)
    expect(result.changedKeys).toHaveLength(2)
    expect(result.unchangedKeys).toHaveLength(0)
  })

  it('empty source entries', () => {
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'Hallo' } },
    ])

    const result = diff([], log, ['de'])

    expect(result.newKeys).toHaveLength(0)
    expect(result.changedKeys).toHaveLength(0)
    expect(result.unchangedKeys).toHaveLength(0)
    expect(result.orphanedKeys).toEqual(['common::title'])
  })

  it('new keys do NOT appear in missingPerLocale', () => {
    const entries = [entry('title', 'Hello'), entry('newKey', 'New')]
    const log = logWithEntries([
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'Hallo' } },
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
      { key: 'title', namespace: 'common', value: 'Hello', targets: { de: 'Hallo' } },
    ])

    const result = diff(entries, log, ['de'])

    expect(result.unchangedKeys).toHaveLength(1)
    expect(result.unchangedKeys[0].namespace).toBe('common')
    expect(result.newKeys).toHaveLength(1)
    expect(result.newKeys[0].namespace).toBe('admin')
  })
})
