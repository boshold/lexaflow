import { describe, expect, it } from 'vitest'
import { mergeLockVersions } from '../../../src/lock/three-way.js'
import type { LockEntry, TranslationLock } from '../../../src/lock/manager.js'

function lock(entries: Record<string, LockEntry>): TranslationLock {
  return { version: 7, entries }
}
const kran: LockEntry = { sourceHash: 's1', targets: { de: 'd1', fr: 'f1' } }

describe('mergeLockVersions', () => {
  it('merges outdated markers per locale when both kept the source hash', () => {
    const file: LockEntry = { sourceHash: 's2', targets: { de: 'd1', en: 'e1', fr: 'f1' }, outdated: ['en', 'fr'] }
    const ours = lock({ file: { ...file, targets: { ...file.targets, en: 'e2' }, outdated: ['fr'] } })
    const theirs = lock({ file: { ...file, targets: { ...file.targets, de: 'd2' } } })
    expect(mergeLockVersions(lock({ file }), ours, theirs)).toEqual({
      lock: lock({ file: { sourceHash: 's2', targets: { de: 'd2', en: 'e2', fr: 'f1' }, outdated: ['fr'] } }),
      conflicts: [],
    })
  })

  it('keeps an outdated marker that only one side added for a new target', () => {
    const base = lock({ file: { sourceHash: 's2', targets: { de: 'd1' } } })
    const ours = lock({ file: { sourceHash: 's2', targets: { de: 'd2', en: 'e1' }, outdated: ['en'] } })
    const theirs = lock({ file: { sourceHash: 's2', targets: { de: 'd1', en: 'e1' } } })
    expect(mergeLockVersions(base, ours, theirs).lock.entries.file).toEqual({ sourceHash: 's2', targets: { de: 'd2', en: 'e1' }, outdated: ['en'] })
  })

  it('takes the side that moved the source hash with its outdated markers', () => {
    const base = lock({ file: { sourceHash: 's1', targets: { de: 'd1', en: 'e1' } } })
    const ours = lock({ file: { sourceHash: 's2', targets: { de: 'd2', en: 'e1' }, outdated: ['en'] } })
    expect(mergeLockVersions(base, ours, base)).toEqual({ lock: ours, conflicts: [] })
    expect(mergeLockVersions(base, base, ours)).toEqual({ lock: ours, conflicts: [] })
  })

  it('takes additions, deletions and edits from either side', () => {
    const base = lock({ kran, gabel: { sourceHash: 'g', targets: { de: 'g1' } }, old: { sourceHash: 'o', targets: {} } })
    const ours = lock({ ...base.entries, kran: { ...kran, targets: { ...kran.targets, de: 'd2' } }, added1: { sourceHash: 'a', targets: {} } })
    const { old: _old, ...withoutOld } = base.entries
    const theirs = lock({ ...withoutOld, gabel: { sourceHash: 'g', targets: { de: 'g2' } }, added2: { sourceHash: 'b', targets: {} } })

    expect(mergeLockVersions(base, ours, theirs)).toEqual({
      lock: lock({
        added1: { sourceHash: 'a', targets: {} },
        added2: { sourceHash: 'b', targets: {} },
        gabel: { sourceHash: 'g', targets: { de: 'g2' } },
        kran: { sourceHash: 's1', targets: { de: 'd2', fr: 'f1' } },
      }),
      conflicts: [],
    })
  })

  it('merges different locales of one entry when both kept the source hash', () => {
    const ours = lock({ kran: { ...kran, targets: { de: 'd2', fr: 'f1' } } })
    const theirs = lock({ kran: { ...kran, targets: { de: 'd1', fr: 'f2', es: 'e1' }, adopted: ['fr'] } })
    expect(mergeLockVersions(lock({ kran }), ours, theirs)).toEqual({
      lock: lock({ kran: { sourceHash: 's1', targets: { de: 'd2', es: 'e1', fr: 'f2' }, adopted: ['fr'] } }),
      conflicts: [],
    })
  })

  it('merges count markers as a union when both kept the source hash', () => {
    const file: LockEntry = { sourceHash: 's1', targets: { de: 'd1', fr: 'f1' } }
    const base = lock({ file })
    const ours = lock({ file: { ...file, targets: { de: 'd2', fr: 'f1' }, count: ['de'] } })
    const theirs = lock({ file: { ...file, targets: { de: 'd1', fr: 'f2' }, count: ['fr'] } })
    expect(mergeLockVersions(base, ours, theirs)).toEqual({
      lock: lock({ file: { sourceHash: 's1', targets: { de: 'd2', fr: 'f2' }, count: ['de', 'fr'] } }),
      conflicts: [],
    })
    expect(mergeLockVersions(base, lock({ file: { ...file, count: ['de'] } }), base)).toEqual({ lock: lock({ file: { ...file, count: ['de'] } }), conflicts: [] })
  })

  it('merges review memory per locale, joins the checks of the same value and keeps ours for different values', () => {
    const file: LockEntry = { sourceHash: 's1', targets: { de: 'd1', fr: 'f1' } }
    const base = lock({ file: { ...file, reviewed: { fr: 'v0:glossary' } } })
    const ours = lock({ file: { ...file, reviewed: { de: 'v1:unchanged', fr: 'v0:glossary' } } })
    const theirs = lock({ file: { ...file, reviewed: { fr: 'v2:leftover' } } })
    const merged = { lock: lock({ file: { ...file, reviewed: { de: 'v1:unchanged', fr: 'v2:leftover' } } }), conflicts: [] }
    expect(mergeLockVersions(base, ours, theirs)).toEqual(merged)
    expect(mergeLockVersions(base, theirs, ours)).toEqual(merged)

    const same = mergeLockVersions(lock({ file }), lock({ file: { ...file, reviewed: { de: 'v:unchanged' } } }), lock({ file: { ...file, reviewed: { de: 'v:glossary' } } }))
    expect(same).toEqual({ lock: lock({ file: { ...file, reviewed: { de: 'v:glossary,unchanged' } } }), conflicts: [] })
    const swapped = mergeLockVersions(lock({ file }), lock({ file: { ...file, reviewed: { de: 'v:glossary' } } }), lock({ file: { ...file, reviewed: { de: 'v:unchanged' } } }))
    expect(swapped).toEqual(same)

    const different = mergeLockVersions(lock({ file }), lock({ file: { ...file, reviewed: { de: 'a:glossary' } } }), lock({ file: { ...file, reviewed: { de: 'b:glossary' } } }))
    expect(different).toEqual({ lock: lock({ file: { ...file, reviewed: { de: 'a:glossary' } } }), conflicts: [] })
  })

  it('merges adopted markers per locale', () => {
    const base = lock({ kran: { ...kran, adopted: ['de'] } })
    const ours = lock({ kran: { ...kran, adopted: ['de', 'fr'] } })
    const theirs = lock({ kran: { ...kran, targets: { de: 'd2', fr: 'f1' } } })
    expect(mergeLockVersions(base, ours, theirs)).toEqual({
      lock: lock({ kran: { sourceHash: 's1', targets: { de: 'd2', fr: 'f1' }, adopted: ['fr'] } }),
      conflicts: [],
    })
  })

  it('accepts the same edit on both sides', () => {
    const edited = lock({ kran: { sourceHash: 's2', targets: { de: 'd9' } } })
    expect(mergeLockVersions(lock({ kran }), edited, edited)).toEqual({ lock: edited, conflicts: [] })
  })

  it('keeps ours and reports the id when both changed an entry differently', () => {
    const ours = lock({ kran: { sourceHash: 's2', targets: { de: 'x' } } })
    const theirs = lock({ kran: { sourceHash: 's3', targets: { de: 'y' } } })
    expect(mergeLockVersions(lock({ kran }), ours, theirs)).toEqual({ lock: ours, conflicts: ['kran'] })

    const sameLocale = mergeLockVersions(lock({ kran }), lock({ kran: { ...kran, targets: { de: 'x', fr: 'f1' } } }), lock({ kran: { ...kran, targets: { de: 'y', fr: 'f1' } } }))
    expect(sameLocale.conflicts).toEqual(['kran'])
    expect(sameLocale.lock.entries.kran?.targets.de).toBe('x')
  })

  it('reports a deletion against an edit as a conflict and keeps ours', () => {
    const theirs = lock({ kran: { ...kran, targets: { de: 'd2' } } })
    expect(mergeLockVersions(lock({ kran }), lock({}), theirs)).toEqual({ lock: lock({}), conflicts: ['kran'] })
  })
})
