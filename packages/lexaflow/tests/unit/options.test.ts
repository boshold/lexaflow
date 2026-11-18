import { describe, it, expect } from 'vitest'
import { toLogLevel, toTranslateOptions } from '../../src/options.js'

describe('toTranslateOptions', () => {
  it('converts CLI options to TranslateOptions', () => {
    const result = toTranslateOptions({
      dry: true,
      ci: true,
      force: true,
      prune: true,
      locales: 'de,fr',
      keys: 'nav.*',
      maxCost: '2.5',
    })

    expect(result).toEqual({
      mode: undefined,
      humanEdits: undefined,
      dry: true,
      ci: true,
      force: true,
      prune: true,
      locales: ['de', 'fr'],
      keys: 'nav.*',
      maxCost: 2.5,
    })
  })

  it('passes --include-adopted and --reset-lock only when set', () => {
    expect(toTranslateOptions({ force: true, includeAdopted: true, resetLock: true })).toMatchObject({
      force: true,
      includeAdopted: true,
      resetLock: true,
    })
    expect(toTranslateOptions({ force: true })).not.toHaveProperty('includeAdopted')
  })

  it('handles empty options', () => {
    const result = toTranslateOptions({})

    expect(result).toEqual({
      mode: undefined,
      humanEdits: undefined,
      dry: undefined,
      ci: undefined,
      force: undefined,
      prune: undefined,
      locales: undefined,
      keys: undefined,
      maxCost: undefined,
    })
  })

  it('keeps AI provider selection out of TranslateOptions', () => {
    const result = toTranslateOptions({ aiProvider: 'anthropic', aiModel: 'claude-x', dry: true })

    expect(result).not.toHaveProperty('aiProvider')
    expect(result).not.toHaveProperty('aiModel')
    expect(result.dry).toBe(true)
  })

  it('trims locale whitespace', () => {
    const result = toTranslateOptions({ locales: ' de , fr , es ' })
    expect(result.locales).toEqual(['de', 'fr', 'es'])
  })
})

describe('toLogLevel', () => {
  it('maps default, verbose, and quiet levels', () => {
    expect(toLogLevel({})).toBe(3)
    expect(toLogLevel({ verbose: true })).toBe(4)
    expect(toLogLevel({ quiet: true })).toBe(2)
    expect(toLogLevel({ verbose: true, quiet: true })).toBe(2)
  })
})
