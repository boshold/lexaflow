import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseSourceFile } from '../../../src/parsers/detect.js'

const fixturesDir = resolve(import.meta.dirname, '../../fixtures')

describe('parseSourceFile', () => {
  it('routes .json to JSON parser', () => {
    const result = parseSourceFile('file.json', '{"key": "value"}')
    expect(result).toEqual({ key: 'value' })
  })

  it('routes .json5 to JSON5 parser', () => {
    const result = parseSourceFile('file.json5', '{ key: "value", }')
    expect(result).toEqual({ key: 'value' })
  })

  it('routes .yaml to YAML parser', () => {
    const result = parseSourceFile('file.yaml', 'key: value')
    expect(result).toEqual({ key: 'value' })
  })

  it('routes .yml to YAML parser', () => {
    const result = parseSourceFile('file.yml', 'key: value')
    expect(result).toEqual({ key: 'value' })
  })

  it('throws on unknown extension (.txt)', () => {
    expect(() => parseSourceFile('file.txt', 'content')).toThrow('Unsupported file format')
    expect(() => parseSourceFile('file.txt', 'content')).toThrow('.json, .json5, .yaml, .yml')
  })

  it('wraps parse errors with file path context', () => {
    expect(() => parseSourceFile('locales/en.json', '{invalid')).toThrow(
      'Error parsing "locales/en.json"',
    )
  })

  it('handles case-insensitive extensions', () => {
    const result = parseSourceFile('file.JSON', '{"key": "value"}')
    expect(result).toEqual({ key: 'value' })
  })

  describe('fixture files', () => {
    it('parses source-flat.json', () => {
      const content = readFileSync(resolve(fixturesDir, 'source-flat.json'), 'utf-8')
      const result = parseSourceFile('source-flat.json', content)
      expect(result).toHaveProperty('nav.home', 'Home')
    })

    it('parses source-nested.json', () => {
      const content = readFileSync(resolve(fixturesDir, 'source-nested.json'), 'utf-8')
      const result = parseSourceFile('source-nested.json', content)
      expect(result).toHaveProperty('nav')
    })

    it('parses source-mixed.json', () => {
      const content = readFileSync(resolve(fixturesDir, 'source-mixed.json'), 'utf-8')
      const result = parseSourceFile('source-mixed.json', content)
      expect(result).toHaveProperty('nav.home', 'Home')
      expect(result).toHaveProperty('dashboard')
    })

    it('parses source-with-metadata.yaml', () => {
      const content = readFileSync(resolve(fixturesDir, 'source-with-metadata.yaml'), 'utf-8')
      const result = parseSourceFile('source-with-metadata.yaml', content)
      expect(result).toHaveProperty('dashboard')
    })

    it('parses source-with-metadata.json5', () => {
      const content = readFileSync(resolve(fixturesDir, 'source-with-metadata.json5'), 'utf-8')
      const result = parseSourceFile('source-with-metadata.json5', content)
      expect(result).toHaveProperty('dashboard')
    })
  })
})
