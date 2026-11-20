import { describe, expect, it } from 'vitest'
import { convertRuntimeToSource, RuntimeSourceConversionError } from '../../../src/core/runtime-source-conversion.js'

const options = { format: 'vue-i18n', file: '/project/source.en.json' } as const

describe('runtime source conversion', () => {
  it.each(['vue-i18n', 'nuxt-i18n', 'i18next'] as const)('preserves typed paths, opaque keys and empty containers for %s', (format) => {
    const input: unknown = JSON.parse('{"z":[],"nested":[{"0":"Number","a.b":"Dot"},[],{}],"__proto__":{"constructor":"Safe"},"title_one":"One","friend_male":"Friend","opaque":"a|b","literal":"A {\'|\'} B"}')
    const result = convertRuntimeToSource(input, { ...options, format })
    expect(result).toEqual({ source: input, imported: 7 })
    expect(Object.keys(result.source)).toEqual(Object.keys(Object(input)))
  })

  it('converts runtime interpolation using tokens without changing links and literals', () => {
    const result = convertRuntimeToSource({ text: "{ second } then {first} and {first} {0} @.upper:product @:{'product'} {'{'} {'@'} {'|'}", product: 'Paper' }, options)
    expect(result.source).toEqual({ text: "{{ second }} then {{first}} and {{first}} {{0}} @.upper:product @:{'product'} {'{'} {'@'} {'|'}", product: 'Paper' })
    expect(result.imported).toBe(2)
  })

  it('leaves i18next interpolation and links intact', () => {
    const input = { text: '{{name}} and {{ other }} $t(product)', product: 'Paper' }
    expect(convertRuntimeToSource(input, { ...options, format: 'i18next' }).source).toEqual(input)
  })

  it.each([{}, { empty: [], nested: { empty: {} } }])('preserves zero-leaf containers', (input) => {
    expect(convertRuntimeToSource(input, options)).toEqual({ source: input, imported: 0 })
  })

  // oxlint-disable-next-line unicorn/no-new-array -- deliberate sparse array
  it.each([null, true, 3, 'text', [], { nested: null }, { nested: false }, { nested: 3 }, { nested: [undefined] }, { nested: new Array(1) }])('rejects unsupported runtime shapes', (input) => {
    expect(() => convertRuntimeToSource(input, options)).toThrowError(expect.objectContaining({ code: 'SOURCE_INVALID' }))
  })

  it.each([
    { $context: 'Runtime data' }, { title: { $value: 'Literal directive' } }, { 'title.$one': 'Literal directive' },
    { 'a.b': 'Literal', a: { b: 'Nested' } }, { text: 'Unclosed {name' }, { text: 'a||b' },
    { text: '{{alreadyDouble}}' },
  ])('refuses source reinterpretation or runtime changes', (input) => {
    expect(() => convertRuntimeToSource(input, options)).toThrowError(expect.objectContaining({ code: 'IMPORT_LOSSY' }))
  })

  it('rejects cyclic runtime input without mutation', () => {
    const input: Record<string, unknown> = { text: 'Text' }
    input.self = input
    expect(() => convertRuntimeToSource(input, options)).toThrow(RuntimeSourceConversionError)
    expect(input.self).toBe(input)
  })

  it('rejects array properties that authoring serialization would drop', () => {
    const array = Object.assign(['Text'], { extra: 'Lost' })
    expect(() => convertRuntimeToSource({ array }, options)).toThrowError(expect.objectContaining({ code: 'SOURCE_INVALID' }))
  })

  it.each([null, [], { item: { $other: 3 } }])('rejects invalid explicit mappings with a typed error', (knownSource) => {
    expect(() => convertRuntimeToSource({ item: 'Text' }, { ...options, knownSource })).toThrowError(expect.objectContaining({ code: 'IMPORT_LOSSY' }))
  })

  it('accepts explicit structured mapping only when its renderer proves runtime identity', () => {
    const input = { item_one: 'One {{count}}', item_other: 'Many {{count}}' }
    const knownSource = { item: { $one: 'One {{count}}', $other: 'Many {{count}}', $context: 'Known original mapping' } }
    expect(convertRuntimeToSource(input, { ...options, format: 'i18next', knownSource })).toEqual({ source: knownSource, imported: 2 })
    expect(() => convertRuntimeToSource({ ...input, item_other: 'Different' }, { ...options, format: 'i18next', knownSource })).toThrowError(expect.objectContaining({ code: 'IMPORT_LOSSY' }))
  })
})
