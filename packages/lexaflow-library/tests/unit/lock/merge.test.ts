import { describe, expect, it } from 'vitest'
import { mergeLockEntries } from '../../../src/lock/merge.js'
import type { LockEntry, TranslationLock } from '../../../src/lock/manager.js'

function lock(entries: Record<string, LockEntry>): TranslationLock {
  return { version: 7, entries }
}

describe('mergeLockEntries', () => {
  it('copies outdated markers and merges them per locale into an equal entry', () => {
    const target = lock({ 'shop::a::::': { sourceHash: 's', targets: { cs: 'c', en: 'e', fr: 'f' }, outdated: ['en'] } })
    mergeLockEntries(target, [{
      lock: lock({
        'old::a::::': { sourceHash: 's', targets: { cs: 'c', en: 'e', fr: 'f' }, outdated: ['fr'] },
        'old::b::::': { sourceHash: 't', targets: { en: 'e' }, outdated: ['en'] },
      }),
      namespace: 'shop',
    }])
    expect(target.entries).toEqual({
      'shop::a::::': { sourceHash: 's', targets: { cs: 'c', en: 'e', fr: 'f' }, outdated: ['en', 'fr'] },
      'shop::b::::': { sourceHash: 't', targets: { en: 'e' }, outdated: ['en'] },
    })
  })
  it('copies count markers and merges them per locale into an equal entry', () => {
    const target = lock({ 'shop::a::::': { sourceHash: 's', targets: { cs: 'c', sk: 'k' }, count: ['cs'] } })
    const counts = mergeLockEntries(target, [{
      lock: lock({
        'old::a::::': { sourceHash: 's', targets: { cs: 'c', sk: 'k' }, count: ['sk'] },
        'old::b::::': { sourceHash: 't', targets: { cs: 'c' }, count: ['cs'] },
      }),
      namespace: 'shop',
    }])
    expect(counts).toEqual({ added: 1, unchanged: 1, conflicts: [] })
    expect(target.entries).toEqual({
      'shop::a::::': { sourceHash: 's', targets: { cs: 'c', sk: 'k' }, count: ['cs', 'sk'] },
      'shop::b::::': { sourceHash: 't', targets: { cs: 'c' }, count: ['cs'] },
    })
  })
  it('merges review memory of an equal entry per locale: checks of the same value join, the existing memory wins otherwise', () => {
    const target = lock({ 'shop::a::::': { sourceHash: 's', targets: { cs: 'c', sk: 'k', pl: 'p' }, reviewed: { cs: 'v1:glossary', pl: 'v3:glossary' } } })
    mergeLockEntries(target, [{
      lock: lock({ 'old::a::::': { sourceHash: 's', targets: { cs: 'c', sk: 'k', pl: 'p' }, reviewed: { cs: 'v9:glossary', sk: 'v2:unchanged', pl: 'v3:leftover' } } }),
      namespace: 'shop',
    }])
    expect(target.entries['shop::a::::']?.reviewed).toEqual({ cs: 'v1:glossary', sk: 'v2:unchanged', pl: 'v3:glossary,leftover' })
  })
})
