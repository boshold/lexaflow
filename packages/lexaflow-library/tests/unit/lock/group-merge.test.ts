import { describe, expect, it } from 'vitest'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { buildRuntimeGroups, groupInputHash } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'
import { mergeGroupLocks } from '../../../src/lock/group-merge.js'
import { mergeGroupLockVersions } from '../../../src/lock/group-three-way.js'
import { emptyGroupLock, parseGroupLock, serializeGroupLock } from '../../../src/lock/v8-codec.js'
import { GroupLockSchema, TargetStateSchema } from '../../../src/lock/v8-schema.js'
import type { GroupLock, LockGroup, TargetState } from '../../../src/lock/v8-schema.js'
import { createGroupId, parseGroupId } from '../../../src/utils/identity.js'

const id = createGroupId('shop', ['items', 0, 'title'])
const otherId = createGroupId('shop', ['other'])

function state(overrides: Partial<TargetState> = {}): TargetState {
  return TargetStateSchema.parse({ valueHash: 'a'.repeat(64), inputHash: 'b'.repeat(64), origin: 'machine', ...overrides })
}

function lock(groups: Record<string, LockGroup> = {}, revision = 0): GroupLock {
  return GroupLockSchema.parse({ version: 8, revision, groups })
}

function targetLock(targets: Record<string, TargetState>, revision = 0): GroupLock {
  return lock({ [id]: { targets } }, revision)
}

function pair(groupId = id, locale = 'en'): string { return JSON.stringify([groupId, locale]) }

describe('mergeGroupLocks', () => {
  it('accepts disjoint locale states and counts pairs rather than groups', () => {
    const en = state()
    const fr = state({ origin: 'baseline', count: true })
    const result = mergeGroupLocks(targetLock({ en }, 3), [{ lock: targetLock({ en, fr }, 7), namespace: 'shop' }])
    expect(result).toEqual({ lock: targetLock({ en, fr }, 8), added: 1, unchanged: 1, conflicts: [] })
  })

  it.each([
    { valueHash: 'c'.repeat(64) }, { inputHash: 'd'.repeat(64) }, { origin: 'human' }, { origin: 'baseline' },
    { count: true },
    { reviewed: { valueHash: 'a'.repeat(64), policyHash: 'e'.repeat(64), checks: ['glossary'] } },
  ])('keeps the complete existing state on a divergent field %#', (change) => {
    const existing = targetLock({ en: state() }, 4)
    const incoming = targetLock({ en: TargetStateSchema.parse({ ...state(), ...change }) }, 99)
    const result = mergeGroupLocks(existing, [{ lock: incoming, namespace: 'shop' }])
    expect(result).toEqual({ lock: existing, added: 0, unchanged: 0, conflicts: [pair()] })
  })

  it('does not union review checks, policies, memory hashes or count markers', () => {
    const reviewed = state({ count: true, reviewed: { valueHash: 'a'.repeat(64), policyHash: 'c'.repeat(64), checks: ['glossary'] } })
    for (const changed of [
      state({ ...reviewed, count: undefined }),
      state({ ...reviewed, reviewed: { ...reviewed.reviewed!, checks: ['leftover'] } }),
      state({ ...reviewed, reviewed: { ...reviewed.reviewed!, policyHash: 'd'.repeat(64) } }),
      state({ ...reviewed, reviewed: { ...reviewed.reviewed!, valueHash: 'e'.repeat(64) } }),
    ]) {
      const result = mergeGroupLocks(targetLock({ en: reviewed }, 1), [{ lock: targetLock({ en: changed }, 9), namespace: 'shop' }])
      expect(result.lock).toEqual(targetLock({ en: reviewed }, 1))
      expect(result.conflicts).toEqual([pair()])
    }
  })

  it('preserves destination revision and canonical bytes for equal reordered payloads', () => {
    const reviewed = state({ reviewed: { valueHash: 'a'.repeat(64), policyHash: 'c'.repeat(64), checks: ['leftover', 'glossary'] } })
    const destination = targetLock({ fr: reviewed, en: state() }, 4)
    const incoming = targetLock({ en: state(), fr: state({ ...reviewed, reviewed: { ...reviewed.reviewed!, checks: ['glossary', 'leftover'] } }) }, 90)
    const result = mergeGroupLocks(destination, [{ lock: serializeGroupLock(incoming), namespace: 'shop' }])
    expect(result.added).toBe(0)
    expect(result.unchanged).toBe(2)
    expect(serializeGroupLock(result.lock)).toBe(serializeGroupLock(destination))
  })

  it('counts repeated pairs once and retains the first accepted state', () => {
    const first = targetLock({ en: state() }, 2)
    const changed = targetLock({ en: state({ origin: 'human' }) }, 9)
    const result = mergeGroupLocks(emptyGroupLock(), [first, first, changed, changed].map(input => ({ lock: input, namespace: 'shop' })))
    expect(result).toEqual({ lock: targetLock({ en: state() }, 10), added: 1, unchanged: 0, conflicts: [pair()] })
    const existing = mergeGroupLocks(first, [first, first, changed, changed].map(input => ({ lock: input, namespace: 'shop' })))
    expect(existing).toEqual({ lock: first, added: 0, unchanged: 1, conflicts: [pair()] })
  })

  it('remaps decoded tuples while preserving typed paths and literal separators', () => {
    const namespace = 'new::"\\[namespace]'
    const paths = [['items', 0, 'title'], ['items', '0', 'title'], ['items.title'], ['__proto__']]
    const source = lock(Object.fromEntries(paths.map(path => [createGroupId('old::ns', path), { targets: { en: state() } }])))
    const result = mergeGroupLocks(emptyGroupLock(), [{ lock: source, namespace }])
    expect(result.added).toBe(4)
    expect(Object.keys(result.lock.groups).map(parseGroupId)).toEqual(paths.map(path => createGroupId(namespace, path)).sort().map(parseGroupId))
    expect(serializeGroupLock(parseGroupLock(serializeGroupLock(result.lock), '<test>'))).toBe(serializeGroupLock(result.lock))
  })

  it('reports remapping collisions as unique sorted unambiguous tuples', () => {
    const source = lock({
      [createGroupId('a', ['x::en'])]: { targets: { 'en::fr': state() } },
      [createGroupId('b', ['x::en'])]: { targets: { 'en::fr': state({ origin: 'human' }) } },
      [createGroupId('c', ['x::en'])]: { targets: { 'en::fr': state({ origin: 'baseline' }) } },
      [createGroupId('a', ['x'])]: { targets: { 'en::en::fr': state() } },
    })
    const result = mergeGroupLocks(emptyGroupLock(), [{ lock: source, namespace: '::' }])
    expect(result.added).toBe(2)
    expect(result.conflicts).toEqual([pair(createGroupId('::', ['x::en']), 'en::fr')])
  })

  it('handles prototype-like locale keys as own data', () => {
    const targets = Object.fromEntries(['__proto__', 'constructor', 'toString', 'hasOwnProperty'].map(locale => [locale, state()]))
    const source = targetLock(targets)
    const result = mergeGroupLocks(emptyGroupLock(), [{ lock: source, namespace: 'shop' }])
    expect(result.added).toBe(4)
    expect(result.lock.groups[id]?.targets).toEqual(targets)
    for (const locale of Object.keys(targets)) expect(Object.hasOwn(result.lock.groups[id]!.targets, locale)).toBe(true)
    expect(mergeGroupLocks(result.lock, [{ lock: source, namespace: 'shop' }]).unchanged).toBe(4)
  })

  it('retains orphan and empty groups without counting empty groups as accepted pairs', () => {
    const orphan = createGroupId('old', ['removed'])
    const destination = lock({ [orphan]: { targets: { en: state() } }, [id]: { targets: {} } }, 5)
    const source = lock({ [otherId]: { targets: {} } }, 7)
    const result = mergeGroupLocks(destination, [{ lock: source, namespace: 'shop' }])
    expect(result.lock).toEqual(lock({ ...destination.groups, [otherId]: { targets: {} } }, 8))
    expect(result.added).toBe(0)
    expect(result.unchanged).toBe(0)
    expect(mergeGroupLocks(destination, []).lock).toEqual(destination)
  })

  it('returns independent nested states without mutating destination or sources', () => {
    const target = state({ reviewed: { valueHash: 'a'.repeat(64), policyHash: 'c'.repeat(64), checks: ['glossary'] } })
    const destination = targetLock({ en: target }, 2)
    const source = targetLock({ fr: target }, 3)
    const before = structuredClone([destination, source])
    const result = mergeGroupLocks(destination, [{ lock: source, namespace: 'shop' }])
    result.lock.groups[id]!.targets.en!.reviewed!.checks.push('leftover')
    result.lock.groups[id]!.targets.fr!.inputHash = 'e'.repeat(64)
    expect([destination, source]).toEqual(before)
  })

  it.each([6, 7, 9])('rejects legacy/unknown version %s with explicit rebuild guidance', (version) => {
    expect(() => mergeGroupLocks(emptyGroupLock(), [{ lock: { version, entries: {} }, namespace: '' }]))
      .toThrow(expect.objectContaining({ code: 'LOCK_UNSUPPORTED_VERSION', message: expect.stringContaining('rebuild/adopt') }))
  })

  it.each([
    { version: 8, revision: 0, groups: { 'shop::key': { targets: {} } } },
    { version: 8, revision: 0, groups: { [id]: { targets: { en: { ...state(), count: false } } } } },
    { version: 8, revision: 0, groups: {}, unknown: true },
    { version: 8, revision: -1, groups: {} },
  ])('rejects invalid state before returning a merge %#', (invalid) => {
    expect(() => mergeGroupLocks(emptyGroupLock(), [{ lock: invalid, namespace: '' }]))
      .toThrow(expect.objectContaining({ code: 'LOCK_INVALID_SCHEMA' }))
    expect(() => mergeGroupLocks(invalid, [])).toThrow(expect.objectContaining({ code: 'LOCK_INVALID_SCHEMA' }))
  })

  it('rejects revision overflow only when the destination payload changes', () => {
    const destination = targetLock({ en: state() }, Number.MAX_SAFE_INTEGER)
    expect(mergeGroupLocks(destination, [{ lock: destination, namespace: 'shop' }]).lock.revision).toBe(Number.MAX_SAFE_INTEGER)
    expect(() => mergeGroupLocks(destination, [{ lock: targetLock({ fr: state() }), namespace: 'shop' }]))
      .toThrow(expect.objectContaining({ code: 'LOCK_INVALID_SCHEMA', locations: [['revision']] }))
  })
})

describe('mergeGroupLockVersions', () => {
  it('merges disjoint locale changes as whole historical states', () => {
    const original = state()
    const en = state({ inputHash: 'c'.repeat(64), origin: 'human' })
    const fr = state({ inputHash: 'd'.repeat(64), count: true })
    const result = mergeGroupLockVersions(targetLock({ en: original, fr: original }, 2), targetLock({ en, fr: original }, 4), targetLock({ en: original, fr }, 8))
    expect(result).toEqual({ lock: targetLock({ en, fr }, 9), conflicts: [] })
  })

  it('takes one-sided edits and deletions without conflicts', () => {
    const before = targetLock({ en: state(), fr: state() }, 2)
    const incoming = targetLock({ en: state({ count: true }) }, 8)
    expect(mergeGroupLockVersions(before, before, incoming)).toEqual({ lock: { ...incoming, revision: 9 }, conflicts: [] })
    expect(mergeGroupLockVersions(before, incoming, before)).toEqual({ lock: incoming, conflicts: [] })
  })

  it.each([
    { valueHash: 'c'.repeat(64) }, { inputHash: 'd'.repeat(64) }, { origin: 'human' }, { count: true },
    { reviewed: { valueHash: 'a'.repeat(64), policyHash: 'c'.repeat(64), checks: ['glossary'] } },
  ])('keeps ours for divergent same-target edits %#', (change) => {
    const base = targetLock({ en: state() }, 1)
    const ours = targetLock({ en: state({ origin: 'baseline' }) }, 4)
    const theirs = targetLock({ en: TargetStateSchema.parse({ ...state(), ...change }) }, 9)
    expect(mergeGroupLockVersions(base, ours, theirs)).toEqual({ lock: ours, conflicts: [pair()] })
  })

  it('does not union incompatible review memory on both branches', () => {
    const original = state({ reviewed: { valueHash: 'a'.repeat(64), policyHash: 'b'.repeat(64), checks: ['glossary'] } })
    const ours = state({ ...original, reviewed: { ...original.reviewed!, checks: ['leftover'] } })
    const theirs = state({ ...original, reviewed: { ...original.reviewed!, policyHash: 'c'.repeat(64) } })
    expect(mergeGroupLockVersions(targetLock({ en: original }), targetLock({ en: ours }, 2), targetLock({ en: theirs }, 3)))
      .toEqual({ lock: targetLock({ en: ours }, 2), conflicts: [pair()] })
  })

  it('reports deletion/edit conflicts and retains our deletion or edited state', () => {
    const base = targetLock({ en: state() }, 1)
    const edited = targetLock({ en: state({ origin: 'human' }) }, 3)
    const deleted = lock({}, 2)
    expect(mergeGroupLockVersions(base, deleted, edited)).toEqual({ lock: deleted, conflicts: [pair()] })
    expect(mergeGroupLockVersions(base, edited, deleted)).toEqual({ lock: edited, conflicts: [pair()] })
  })

  it.each([undefined, '', ' \n\t'])('treats empty ancestor %s as an empty v8 lock', (base) => {
    const ours = targetLock({ en: state() }, 2)
    const theirs = targetLock({ fr: state() }, 5)
    expect(mergeGroupLockVersions(base, ours, serializeGroupLock(theirs)))
      .toEqual({ lock: targetLock({ en: state(), fr: state() }, 6), conflicts: [] })
  })

  it('resolves empty-group membership without silently dropping groups', () => {
    const emptyGroup = lock({ [id]: { targets: {} } }, 1)
    const absent = emptyGroupLock()
    expect(mergeGroupLockVersions(absent, emptyGroup, absent).lock).toEqual(emptyGroup)
    expect(mergeGroupLockVersions(absent, absent, emptyGroup).lock).toEqual({ ...emptyGroup, revision: 2 })
    expect(mergeGroupLockVersions(emptyGroup, absent, emptyGroup).lock).toEqual(absent)
    expect(mergeGroupLockVersions(emptyGroup, emptyGroup, absent).lock).toEqual(lock({}, 2))
    expect(mergeGroupLockVersions(emptyGroup, absent, absent).lock).toEqual(absent)
    expect(mergeGroupLockVersions(emptyGroup, emptyGroup, emptyGroup).lock).toEqual(emptyGroup)
  })

  it('retains a group when merged targets exist despite concurrent empty-group deletion', () => {
    const base = lock({ [id]: { targets: {} } }, 1)
    const theirs = targetLock({ en: state() }, 3)
    const result = mergeGroupLockVersions(base, lock({}, 2), theirs)
    expect(result).toEqual({ lock: targetLock({ en: state() }, 4), conflicts: [] })
  })

  it('handles prototype locale additions, changes and deletions', () => {
    const base = targetLock(Object.fromEntries([['__proto__', state()]]), 1)
    const ours = targetLock(Object.fromEntries([['__proto__', state({ count: true })], ['constructor', state()]]), 2)
    const theirs = targetLock({ toString: state() }, 3)
    const result = mergeGroupLockVersions(base, ours, theirs)
    expect(result.conflicts).toEqual([pair(id, '__proto__')])
    expect(result.lock.groups[id]?.targets).toEqual(Object.fromEntries([['__proto__', state({ count: true })], ['constructor', state()], ['toString', state()]]))
    expect(result.lock.revision).toBe(4)
  })

  it('sorts conflict tuples and serializes merged states deterministically', () => {
    const first = lock({ [otherId]: { targets: { z: state(), a: state() } }, [id]: { targets: { en: state() } } }, 1)
    const second = lock(Object.fromEntries(Object.entries(first.groups).reverse().map(([key, group]) => [key, {
      targets: Object.fromEntries(Object.keys(group.targets).reverse().map(locale => [locale, state({ origin: 'human' })])),
    }])), 2)
    const result = mergeGroupLockVersions('', first, second)
    expect(result.conflicts).toEqual([pair(otherId, 'a'), pair(otherId, 'z'), pair()].sort())
    expect(serializeGroupLock(result.lock)).toBe(serializeGroupLock(first))
    const repeated = mergeGroupLockVersions('', result.lock, second)
    expect(serializeGroupLock(repeated.lock)).toBe(serializeGroupLock(result.lock))
    expect(repeated.conflicts).toEqual(result.conflicts)
  })

  it('never mutates caller state or aliases returned review memory', () => {
    const target = state({ reviewed: { valueHash: 'a'.repeat(64), policyHash: 'c'.repeat(64), checks: ['glossary'] } })
    const base = targetLock({ en: target })
    const ours = targetLock({ en: target }, 2)
    const theirs = targetLock({ fr: target }, 3)
    const snapshot = structuredClone([base, ours, theirs])
    const result = mergeGroupLockVersions(base, ours, theirs)
    result.lock.groups[id]!.targets.fr!.reviewed!.checks.push('leftover')
    expect([base, ours, theirs]).toEqual(snapshot)
  })

  it('retains historical hashes when branch source membership merges into a new input', () => {
    const options = { ...buildDefaultConfig(), sourceLocale: 'en', targetLocales: ['de', 'fr'], outputDir: '/project/output' }
    function groups(forms: Record<string, string>) {
      const catalog = buildSourceCatalog({ items: forms }, { namespace: 'shop', file: '/project/source.json' })
      return buildRuntimeGroups(catalog.entries, new Map([[catalog.file, catalog.tree]]), options)
    }
    const before = groups({ $one: 'One item', $other: 'Many items' })
    const left = groups({ $one: 'One changed item', $other: 'Many items' })
    const right = groups({ $one: 'One item', $other: 'Many changed items' })
    const combined = groups({ $one: 'One changed item', $other: 'Many changed items' })
    const groupId = before[0]!.id
    const originals = Object.fromEntries(before.map(group => [group.locale, state({ inputHash: groupInputHash(group) })]))
    const ours = { ...originals, de: state({ inputHash: groupInputHash(left.find(group => group.locale === 'de')!) }) }
    const theirs = { ...originals, fr: state({ inputHash: groupInputHash(right.find(group => group.locale === 'fr')!) }) }
    const result = mergeGroupLockVersions(lock({ [groupId]: { targets: originals } }, 1), lock({ [groupId]: { targets: ours } }, 2), lock({ [groupId]: { targets: theirs } }, 3))
    for (const group of combined) {
      const target = result.lock.groups[group.id]!.targets[group.locale]!
      expect(target.inputHash).toBe(group.locale === 'de' ? ours.de.inputHash : theirs.fr.inputHash)
      expect(target.inputHash).not.toBe(groupInputHash(group))
    }
    expect(result.conflicts).toEqual([])
  })

  it('rejects unsupported or malformed input on every side without an implicit converter', () => {
    const legacy = { version: 7, entries: {} }
    const valid = emptyGroupLock()
    for (const inputs of [[legacy, valid, valid], [valid, legacy, valid], [valid, valid, legacy]]) {
      expect(() => mergeGroupLockVersions(inputs[0], inputs[1], inputs[2]))
        .toThrow(expect.objectContaining({ code: 'LOCK_UNSUPPORTED_VERSION' }))
    }
    expect(() => mergeGroupLockVersions('not json', valid, valid)).toThrow(expect.objectContaining({ code: 'LOCK_INVALID_JSON' }))
  })

  it('rejects changed revision overflow but preserves identical destination state', () => {
    const ours = targetLock({ en: state() }, Number.MAX_SAFE_INTEGER)
    expect(mergeGroupLockVersions('', ours, ours).lock.revision).toBe(Number.MAX_SAFE_INTEGER)
    expect(() => mergeGroupLockVersions('', ours, targetLock({ fr: state() })))
      .toThrow(expect.objectContaining({ code: 'LOCK_INVALID_SCHEMA', locations: [['revision']] }))
  })
})
