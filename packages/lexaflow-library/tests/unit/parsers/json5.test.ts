import { describe, it, expect } from 'vitest'
import { parseJson5 } from '../../../src/parsers/json5.js'

describe('parseJson5', () => {
  it('parses with comments', () => {
    const input = `{
      // This is a comment
      "key": "value"
    }`
    expect(parseJson5(input)).toEqual({ key: 'value' })
  })

  it('parses with trailing commas', () => {
    const input = `{
      "a": "1",
      "b": "2",
    }`
    expect(parseJson5(input)).toEqual({ a: '1', b: '2' })
  })

  it('parses unquoted keys', () => {
    const input = `{ key: "value", nested: { inner: "data" } }`
    expect(parseJson5(input)).toEqual({ key: 'value', nested: { inner: 'data' } })
  })

  it('parses single-quoted strings', () => {
    const input = `{ key: 'value' }`
    expect(parseJson5(input)).toEqual({ key: 'value' })
  })

  it.each(['null', "['a']", "'text'", '42'])('rejects a root that is not an object: %s', (input) => {
    expect(() => parseJson5(input)).toThrow('Failed to parse JSON5: root must be an object')
  })

  it('throws on malformed input', () => {
    expect(() => parseJson5('{ key: }')).toThrow('Failed to parse JSON5')
  })

  it('returns empty object for empty string', () => {
    expect(parseJson5('')).toEqual({})
  })
})
