import { describe, expect, it } from 'vitest'
import { createGroupId } from '../../../src/utils/identity.js'
import { GroupLockSchema } from '../../../src/lock/v8-schema.js'
import { GroupLockError } from '../../../src/lock/v8-errors.js'
import { emptyGroupLock, parseGroupLock, serializeGroupLock, withGroupTarget } from '../../../src/lock/v8-codec.js'
import type { TargetState } from '../../../src/lock/v8-schema.js'
import { LOCK_VERSION } from '../../../src/lock/schema.js'

const state: TargetState = { valueHash: 'a'.repeat(64), inputHash: 'b'.repeat(64), origin: 'machine' }
const id = createGroupId('', ['items', 0, 'title'])

function lock() { return withGroupTarget(emptyGroupLock(), id, 'en', state) }

describe('internal v8 group lock', () => {
  it('keeps public v7 and starts an empty v8 lock at revision zero', () => {
    expect(LOCK_VERSION).toBe(7)
    expect(emptyGroupLock()).toEqual({ version: 8, revision: 0, groups: {} })
    expect(parseGroupLock(serializeGroupLock(emptyGroupLock()), 'lock.json')).toEqual(emptyGroupLock())
  })

  it('roundtrips typed paths, literal dots, prototype keys and escaped namespaces', () => {
    const ids = [id, createGroupId('a"\\b', ['items', '0', 'title']), createGroupId('', ['items.title']), createGroupId('', ['__proto__'])]
    let value = emptyGroupLock()
    for (const key of ids) value = withGroupTarget(value, key, '__proto__', state)
    expect(parseGroupLock(serializeGroupLock(value), 'lock.json')).toEqual(value)
    expect(Object.keys(value.groups)).toHaveLength(4)
    expect(Object.hasOwn(value.groups[id]!.targets, '__proto__')).toBe(true)
  })

  it('uses stable group, locale, check and field ordering with one group per line', () => {
    const second = createGroupId('', ['A'])
    const reviewed = { ...state, count: true, reviewed: { valueHash: state.valueHash, policyHash: 'c'.repeat(64), checks: ['plural-forms', 'glossary'] } }
    const a = GroupLockSchema.parse({ version: 8, revision: 4, groups: {
      [id]: { targets: { 'ä': reviewed, z: state, A: state, '2': state, '10': state } }, [second]: { targets: { en: state } },
    } })
    const b = GroupLockSchema.parse({ groups: {
      [second]: { targets: { en: state } }, [id]: { targets: { '10': state, '2': state, A: state, z: state, 'ä': { ...reviewed, reviewed: { ...reviewed.reviewed, checks: ['glossary', 'plural-forms'] } } } },
    }, revision: 4, version: 8 })
    const bytes = serializeGroupLock(a)
    expect(bytes).toBe(serializeGroupLock(b))
    expect(bytes).toContain('"checks":["glossary","plural-forms"]')
    expect(bytes.indexOf('"A":')).toBeLessThan(bytes.indexOf('"z":'))
    expect(bytes.indexOf('"z":')).toBeLessThan(bytes.indexOf('"ä":'))
    expect(bytes.indexOf('"10":')).toBeLessThan(bytes.indexOf('"2":'))
    expect(bytes.endsWith('    "~": null\n  }\n}\n')).toBe(true)
    expect(bytes.split('\n').filter(line => line.includes('"targets":'))).toHaveLength(2)
    expect(parseGroupLock(bytes, 'lock.json')).toEqual(a)
  })

  it('accepts an absent marker but rejects a non-null marker', () => {
    expect(parseGroupLock(JSON.stringify(lock()), 'lock.json')).toEqual(lock())
    expect(() => parseGroupLock(JSON.stringify({ ...lock(), groups: { '~': {} } }), 'lock.json')).toThrow(GroupLockError)
  })

  it.each(['__proto__', 'constructor', 'prototype'])('rejects invalid raw group key %s without silently dropping it', (key) => {
    const raw = `{"version":8,"revision":0,"groups":{${JSON.stringify(key)}:{"targets":{}},"~":null}}`
    expect(() => parseGroupLock(raw, 'lock.json')).toThrow(expect.objectContaining({
      code: 'LOCK_INVALID_SCHEMA', locations: [['groups', key]],
    }))
  })

  it.each(['__proto__', 'constructor', 'prototype', 'unknown'])('rejects unknown root field %s while removing the marker', (key) => {
    for (const groups of ['{}', '{"~":null}']) {
      const raw = `{"version":8,"revision":0,"groups":${groups},${JSON.stringify(key)}:7}`
      expect(() => parseGroupLock(raw, 'lock.json')).toThrow(expect.objectContaining({ code: 'LOCK_INVALID_SCHEMA' }))
    }
  })

  it('reports precise property locations and rejects invalid prototype-like locale state', () => {
    const raw = JSON.stringify({ version: 8, revision: 0, groups: { [id]: { targets: JSON.parse('{"__proto__":{"invalid":true}}') } } })
    expect(() => parseGroupLock(raw, 'lock.json')).toThrow(expect.objectContaining({ code: 'LOCK_INVALID_SCHEMA' }))
    try { parseGroupLock(raw, 'lock.json') } catch (error) {
      expect(error).toBeInstanceOf(GroupLockError)
      if (!(error instanceof GroupLockError)) throw error
      expect(error.locations).toContainEqual(['groups', id, 'targets', '__proto__', 'valueHash'])
    }
  })

  it.each([1, 6, 7, 9, '8', null])('rejects unsupported version %s without fallback', (version) => {
    expect(() => parseGroupLock(JSON.stringify({ version, entries: {} }), '/project/lock.json'))
      .toThrow(expect.objectContaining({ code: 'LOCK_UNSUPPORTED_VERSION', path: '/project/lock.json', locations: [['version']] }))
  })

  it('reports malformed JSON separately from invalid schema', () => {
    expect(() => parseGroupLock('<<<<<<< branch', 'lock.json')).toThrow(expect.objectContaining({ code: 'LOCK_INVALID_JSON' }))
    expect(() => parseGroupLock('{}', 'lock.json')).toThrow(expect.objectContaining({ code: 'LOCK_INVALID_SCHEMA' }))
  })

  it.each([
    { ...lock(), extra: true }, { ...lock(), revision: -1 }, { ...lock(), revision: 1.2 },
    { ...lock(), groups: { 'namespace::key': { targets: {} } } },
    { ...lock(), groups: { '["", ["key"]]': { targets: {} } } },
    { ...lock(), groups: { '["",[-1]]': { targets: {} } } },
    { ...lock(), groups: { [id]: { targets: {}, sourceHash: 'a' } } },
    ...[
      { ...state, valueHash: 'A'.repeat(64) }, { ...state, inputHash: 'short' },
      { ...state, origin: 'unknown' }, { ...state, count: false }, { ...state, outdated: true },
      { ...state, reviewed: { valueHash: state.valueHash, policyHash: 'c'.repeat(64), checks: ['unknown'] } },
      { ...state, reviewed: { valueHash: state.valueHash, policyHash: 'c'.repeat(64), checks: ['empty', 'empty'] } },
      { ...state, reviewed: { valueHash: state.valueHash, policyHash: 'c'.repeat(64), checks: [], extra: true } },
    ].map(target => ({ ...lock(), groups: { [id]: { targets: { en: target } } } })),
  ])('rejects invalid or unknown fields %#', (invalid) => {
    expect(() => parseGroupLock(JSON.stringify(invalid), 'lock.json')).toThrow(expect.objectContaining({ code: 'LOCK_INVALID_SCHEMA' }))
  })

  it('replaces whole target states without advancing other locales or mutating inputs', () => {
    const original = withGroupTarget(lock(), id, 'fr', { ...state, origin: 'human', count: true })
    const updated = withGroupTarget(original, id, 'fr', { ...state, inputHash: 'd'.repeat(64), origin: 'baseline' })
    expect(updated.groups[id]!.targets.fr).toEqual({ ...state, inputHash: 'd'.repeat(64), origin: 'baseline' })
    expect(updated.groups[id]!.targets.en).toEqual(state)
    expect(original.groups[id]!.targets.fr!.count).toBe(true)
    expect(updated.revision).toBe(original.revision)
    expect(withGroupTarget(withGroupTarget(updated, id, 'fr', undefined), id, 'en', undefined)).toEqual(emptyGroupLock())
  })
})
