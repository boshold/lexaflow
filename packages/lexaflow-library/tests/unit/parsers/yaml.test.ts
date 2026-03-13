import { describe, it, expect } from 'vitest'
import { parseYaml } from '../../../src/parsers/yaml.js'

describe('parseYaml', () => {
  it('parses a flat object', () => {
    const input = `
key1: value1
key2: value2
`
    expect(parseYaml(input)).toEqual({ key1: 'value1', key2: 'value2' })
  })

  it('parses a nested object', () => {
    const input = `
nav:
  home: Home
  about: About
`
    expect(parseYaml(input)).toEqual({ nav: { home: 'Home', about: 'About' } })
  })

  it('preserves multiline string with | syntax', () => {
    const input = `
description: |
  Line one.
  Line two.
`
    const result = parseYaml(input)
    expect(result.description).toBe('Line one.\nLine two.\n')
  })

  it('throws on malformed input', () => {
    const input = `
key: value
  bad indent: broken
    another: level
`
    expect(() => parseYaml(input)).toThrow('Failed to parse YAML')
  })

  it('returns empty object for empty string', () => {
    expect(parseYaml('')).toEqual({})
  })

  it('returns empty object for YAML that parses to null', () => {
    expect(parseYaml('---')).toEqual({})
  })
})
