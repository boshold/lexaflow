import { describe, expect, it } from 'vitest'
import { mergeLockEntries } from '../../../src/lock/merge.js'
import type { LockEntry, TranslationLock } from '../../../src/lock/manager.js'

function lock(entries: Record<string, LockEntry>): TranslationLock {
  return { version: 6, entries }
}

describe('mergeLockEntries', () => {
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
})
