import { describe, it, expect } from 'vitest'
import { toTranslateOptions } from '../../src/options.js'

describe('toTranslateOptions', () => {
  it('converts CLI options to TranslateOptions', () => {
    const result = toTranslateOptions({
      dry: true,
      ci: true,
      force: true,
      prune: true,
      locales: 'de,fr',
      keys: 'nav.*',
    })

    expect(result).toEqual({
      dry: true,
      ci: true,
      force: true,
      prune: true,
      locales: ['de', 'fr'],
      keys: 'nav.*',
    })
  })

  it('handles empty options', () => {
    const result = toTranslateOptions({})

    expect(result).toEqual({
      dry: undefined,
      ci: undefined,
      force: undefined,
      prune: undefined,
      locales: undefined,
      keys: undefined,
    })
  })

  it('trims locale whitespace', () => {
    const result = toTranslateOptions({ locales: ' de , fr , es ' })
    expect(result.locales).toEqual(['de', 'fr', 'es'])
  })
})
