import { describe, expect, it } from 'vitest'
import { canonicalJson, createEntryId, createGroupId, parseEntryId, parseGroupId } from '../../../src/utils/identity.js'

describe('portable identity codecs', () => {
  it('keeps namespace, key and variants in collision-free tuples', () => {
    const id = createEntryId({ namespace: 'a::b', key: 'c::d', pluralForm: 'other', contextVariant: 'female' })
    expect(parseEntryId(id)).toEqual(['a::b', 'c::d', 'other', 'female'])
    expect(id).not.toBe(createEntryId({ namespace: 'a', key: 'b::c::d', pluralForm: 'other', contextVariant: 'female' }))
    expect(parseEntryId(createEntryId({ namespace: '', key: '' }))).toEqual(['', '', null, null])
  })

  it('distinguishes literal dotted keys, nested keys, object numbers and array indices', () => {
    const paths = [['a.b'], ['a', 'b'], ['items', '0'], ['items', 0]]
    const ids = paths.map(path => createGroupId('', path))
    expect(new Set(ids).size).toBe(4)
    expect(ids.map(parseGroupId)).toEqual(paths.map(path => ['', path]))
  })

  it.each([
    'null', '[]', '["a","b",null]', '["a","b","unknown",null]',
    '["a","b",null,"other"]', '["a","b",null,null,0]', '["a", "b",null,null]',
  ])('rejects malformed or noncanonical entry tuple %s', (id) => {
    expect(() => parseEntryId(id)).toThrow()
  })

  it.each([
    'null', '["a",[]]', '["a",[null]]', '["a",[-1]]', '["a",[0.5]]',
    '["a",[{}]]', '["a",["key"],0]', '["a", ["key"]]', '["a",[-0]]',
  ])('rejects malformed or noncanonical group tuple %s', (id) => {
    expect(() => parseGroupId(id)).toThrow()
  })
})

describe('canonical JSON', () => {
  it('sorts all object keys by code units while retaining semantic array order', () => {
    expect(canonicalJson({ z: { 2: 'two', 10: 'ten', a: 1 }, a: [2, 1] }))
      .toBe('{"a":[2,1],"z":{"10":"ten","2":"two","a":1}}')
    expect(canonicalJson({ z: true, a: null })).toBe(canonicalJson({ a: null, z: true }))
  })

  it('retains __proto__ as a data key', () => {
    const input: unknown = JSON.parse('{"__proto__":{"x":"kept"},"constructor":"also kept"}')
    expect(canonicalJson(input)).toBe('{"__proto__":{"x":"kept"},"constructor":"also kept"}')
  })

  it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, { value: undefined }, new Date(0)])('rejects non-JSON input %#', (value) => {
    expect(() => canonicalJson(value)).toThrow()
  })
})
