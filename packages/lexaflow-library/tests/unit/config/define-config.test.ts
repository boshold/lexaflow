import { describe, it, expect } from 'vitest'
import { defineConfig } from '../../../src/api/define-config.js'

describe('defineConfig', () => {
  it('returns input unchanged', () => {
    const config = {
      sourceLocale: 'en',
      targetLocales: ['de', 'fr'],
      sourceFiles: ['translations/**/*.json'],
      outputFormat: 'vue-i18n' as const,
    }

    const result = defineConfig(config)

    expect(result).toBe(config)
  })

  it('returns empty object unchanged', () => {
    const config = {}
    const result = defineConfig(config)
    expect(result).toBe(config)
  })

  it('preserves custom adapter object', () => {
    const adapter = {
      name: 'custom',
      translateBatch: async () => ({ translations: [] }),
      checkStatus: async () => ({ available: true }),
      validateConfig: () => {},
    }

    const config = { adapter }
    const result = defineConfig(config)

    expect(result).toBe(config)
    expect(result.adapter).toBe(adapter)
  })
})
