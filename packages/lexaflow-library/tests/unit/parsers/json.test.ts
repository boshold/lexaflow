import { describe, it, expect } from 'vitest'
import { parseJson } from '../../../src/parsers/json.js'

describe('parseJson', () => {
  it('parses a flat object', () => {
    const result = parseJson('{"a": "1", "b": "2"}')
    expect(result).toEqual({ a: '1', b: '2' })
  })

  it('parses a nested object', () => {
    const result = parseJson('{"nav": {"home": "Home", "about": "About"}}')
    expect(result).toEqual({ nav: { home: 'Home', about: 'About' } })
  })

  it('parses arrays', () => {
    const result = parseJson('{"items": ["a", "b", "c"]}')
    expect(result).toEqual({ items: ['a', 'b', 'c'] })
  })

  it('throws on malformed input', () => {
    expect(() => parseJson('{invalid')).toThrow('Failed to parse JSON')
  })

  it.each(['null', '[1, 2]', '"text"', '42'])('rejects a root that is not an object: %s', (input) => {
    expect(() => parseJson(input)).toThrow('Failed to parse JSON: root must be an object')
  })

  it('returns empty object for empty string', () => {
    expect(parseJson('')).toEqual({})
  })

  it('returns empty object for whitespace-only string', () => {
    expect(parseJson('   ')).toEqual({})
  })
})
