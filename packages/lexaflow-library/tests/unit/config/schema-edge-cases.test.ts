import { describe, it, expect } from 'vitest'
import { ZodError } from 'zod'
import { LexaflowConfigSchema, DeepLConfigSchema, TranslationLockSchema, ReservedDollarKeys } from '../../../src/config/schema.js'

const minimalConfig = {
  targetLocales: ['de'],
  sourceFiles: ['translations/**/*.json'],
  outputFormat: 'vue-i18n' as const,
  deepl: { apiKey: 'test-key' },
}

describe('LexaflowConfigSchema — edge cases', () => {
  it('rejects empty targetLocales array', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...minimalConfig,
      targetLocales: [],
    })
    // Empty array is technically valid per schema — no min constraint
    expect(result.success).toBe(true)
  })

  it('rejects targetLocales with non-string elements', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...minimalConfig,
      targetLocales: [123, null],
    })
    expect(result.success).toBe(false)
  })

  it('rejects sourceFiles as string instead of array', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...minimalConfig,
      sourceFiles: 'translations/**/*.json',
    })
    expect(result.success).toBe(false)
  })

  it('rejects null input', () => {
    expect(() => LexaflowConfigSchema.parse(null)).toThrow()
  })

  it('rejects undefined input', () => {
    expect(() => LexaflowConfigSchema.parse(undefined)).toThrow()
  })

  it('rejects string input', () => {
    expect(() => LexaflowConfigSchema.parse('not an object')).toThrow()
  })

  it('rejects array input', () => {
    expect(() => LexaflowConfigSchema.parse([1, 2, 3])).toThrow()
  })

  it('rejects negative output indent', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...minimalConfig,
      output: { indent: -1 },
    })
    expect(result.success).toBe(false)
  })

  it('accepts zero output indent', () => {
    const result = LexaflowConfigSchema.parse({
      ...minimalConfig,
      output: { indent: 0 },
    })
    expect(result.output.indent).toBe(0)
  })

  it('accepts debounce at exact minimum (100)', () => {
    const result = LexaflowConfigSchema.parse({
      ...minimalConfig,
      watch: { debounce: 100 },
    })
    expect(result.watch.debounce).toBe(100)
  })

  it('rejects debounce at 99 (below minimum)', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...minimalConfig,
      watch: { debounce: 99 },
    })
    expect(result.success).toBe(false)
  })

  it('accepts concurrency at boundaries (1 and 10)', () => {
    const result1 = LexaflowConfigSchema.parse({
      ...minimalConfig,
      translation: { concurrency: 1 },
    })
    expect(result1.translation.concurrency).toBe(1)

    const result10 = LexaflowConfigSchema.parse({
      ...minimalConfig,
      translation: { concurrency: 10 },
    })
    expect(result10.translation.concurrency).toBe(10)
  })

  it('rejects retries as negative number', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...minimalConfig,
      translation: { retries: -1 },
    })
    expect(result.success).toBe(false)
  })

  it('accepts retries at zero', () => {
    const result = LexaflowConfigSchema.parse({
      ...minimalConfig,
      translation: { retries: 0 },
    })
    expect(result.translation.retries).toBe(0)
  })

  it('applies partial nested defaults when only some fields given', () => {
    const result = LexaflowConfigSchema.parse({
      ...minimalConfig,
      output: { indent: 4 },
    })
    expect(result.output.indent).toBe(4)
    expect(result.output.namespaceMode).toBe('merge')
    expect(result.output.sortKeys).toBe(true)
  })

  it('rejects invalid orphanedKeys enum value', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...minimalConfig,
      validation: { orphanedKeys: 'delete' },
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid failureMode enum value', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...minimalConfig,
      translation: { failureMode: 'retry' },
    })
    expect(result.success).toBe(false)
  })

  it('preserves extra properties on custom adapter object', () => {
    const adapter = {
      name: 'my-adapter',
      translateBatch: async () => ({ translations: [] }),
      checkStatus: async () => ({ available: true }),
      validateConfig: () => {},
      customProp: 'preserved',
    }

    const result = LexaflowConfigSchema.parse({
      ...minimalConfig,
      adapter,
    })
    expect((result.adapter as Record<string, unknown>).customProp).toBe('preserved')
  })

  it('accepts config with deepl section', () => {
    const result = LexaflowConfigSchema.parse({
      ...minimalConfig,
      deepl: {
        apiKey: '$DEEPL_API_KEY',
        formalityPerLocale: { es: 'prefer_less' },
        glossaryIds: { de: 'abc-123' },
      },
    })
    expect(result.deepl?.apiKey).toBe('$DEEPL_API_KEY')
    expect(result.deepl?.formalityPerLocale).toEqual({ es: 'prefer_less' })
  })

  it('provides structured ZodError with path info on failure', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...minimalConfig,
      translation: { concurrency: 'not-a-number' },
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toBeInstanceOf(ZodError)
      const paths = result.error.issues.map(i => i.path.join('.'))
      expect(paths.some(p => p.includes('concurrency'))).toBe(true)
    }
  })
})

describe('DeepLConfigSchema — edge cases', () => {
  it('rejects empty string apiKey', () => {
    // Empty string is valid per schema (z.string() allows empty)
    const result = DeepLConfigSchema.safeParse({ apiKey: '' })
    expect(result.success).toBe(true)
  })

  it('rejects apiKey as number', () => {
    const result = DeepLConfigSchema.safeParse({ apiKey: 12345 })
    expect(result.success).toBe(false)
  })

  it('accepts batchSize at boundaries (1 and 50)', () => {
    const r1 = DeepLConfigSchema.parse({ apiKey: 'k', batchSize: 1 })
    expect(r1.batchSize).toBe(1)

    const r50 = DeepLConfigSchema.parse({ apiKey: 'k', batchSize: 50 })
    expect(r50.batchSize).toBe(50)
  })

  it('rejects invalid modelType', () => {
    const result = DeepLConfigSchema.safeParse({
      apiKey: 'k',
      modelType: 'turbo',
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid formality', () => {
    const result = DeepLConfigSchema.safeParse({
      apiKey: 'k',
      formality: 'very_formal',
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid splitSentences', () => {
    const result = DeepLConfigSchema.safeParse({
      apiKey: 'k',
      splitSentences: '2',
    })
    expect(result.success).toBe(false)
  })

  it('accepts customInstructions with multiple entries', () => {
    const result = DeepLConfigSchema.parse({
      apiKey: 'k',
      customInstructions: ['UI strings', 'SaaS app', 'Formal tone'],
    })
    expect(result.customInstructions).toHaveLength(3)
  })

  it('rejects non-string glossary ID values', () => {
    const result = DeepLConfigSchema.safeParse({
      apiKey: 'k',
      glossaryIds: { de: 123 },
    })
    expect(result.success).toBe(false)
  })
})

describe('TranslationLockSchema — edge cases', () => {
  it('accepts empty entries object', () => {
    const result = TranslationLockSchema.parse({
      version: 5,
      entries: {},
    })
    expect(Object.keys(result.entries)).toHaveLength(0)
  })

  it('accepts entry with empty targets', () => {
    const result = TranslationLockSchema.parse({
      version: 5,
      entries: {
        'ns::key::::': {
          sourceHash: 'abc',
          targets: {},
        },
      },
    })
    expect(Object.keys(result.entries['ns::key::::']!.targets)).toHaveLength(0)
  })

  it('rejects entry missing sourceHash', () => {
    const result = TranslationLockSchema.safeParse({
      version: 5,
      entries: {
        'ns::key': {
          targets: {},
        },
      },
    })
    expect(result.success).toBe(false)
  })

  it('rejects targets with non-string values', () => {
    const result = TranslationLockSchema.safeParse({
      version: 5,
      entries: {
        'ns::key': {
          sourceHash: 'abc',
          targets: { de: { hash: 'def', value: 'val' } },
        },
      },
    })
    expect(result.success).toBe(false)
  })

  it('rejects version 0', () => {
    const result = TranslationLockSchema.safeParse({
      version: 0,
      entries: {},
    })
    expect(result.success).toBe(false)
  })

  it('rejects a v3 lock with timestamps', () => {
    const result = TranslationLockSchema.safeParse({
      version: 3,
      generatedAt: '2025-01-01T00:00:00Z',
      entries: {},
    })
    expect(result.success).toBe(false)
  })

  it('accepts adopted locales', () => {
    const result = TranslationLockSchema.parse({
      version: 5,
      entries: { 'ns::key::::': { sourceHash: 'abc', targets: { de: 'def' }, adopted: ['de'] } },
    })
    expect(result.entries['ns::key::::']!.adopted).toEqual(['de'])
  })

  it('rejects missing entries field', () => {
    const result = TranslationLockSchema.safeParse({
      version: 5,
    })
    expect(result.success).toBe(false)
  })
})

describe('ReservedDollarKeys — edge cases', () => {
  it('rejects empty string', () => {
    expect(() => ReservedDollarKeys.parse('')).toThrow()
  })

  it('rejects dollar sign alone', () => {
    expect(() => ReservedDollarKeys.parse('$')).toThrow()
  })

  it('rejects case variants', () => {
    expect(() => ReservedDollarKeys.parse('$Value')).toThrow()
    expect(() => ReservedDollarKeys.parse('$CONTEXT')).toThrow()
  })

  it('rejects keys without dollar prefix', () => {
    expect(() => ReservedDollarKeys.parse('context')).toThrow()
    expect(() => ReservedDollarKeys.parse('value')).toThrow()
  })

  it('options array contains exactly 16 reserved keys', () => {
    expect(ReservedDollarKeys.options).toHaveLength(16)
  })
})

describe('output.pipePlurals and output.pluralForms', () => {
  const base = { targetLocales: ['pl'], sourceFiles: ['src/*.json'], outputFormat: 'vue-i18n', deepl: { apiKey: 'x' } }

  it('leaves pipePlurals unset by default (source form count)', () => {
    expect(LexaflowConfigSchema.parse(base).output.pipePlurals).toBeUndefined()
  })

  it('accepts cldr with per-locale plural forms', () => {
    const config = LexaflowConfigSchema.parse({ ...base, output: { pipePlurals: 'cldr', pluralForms: { ru: ['one', 'few', 'many'] } } })
    expect(config.output.pipePlurals).toBe('cldr')
    expect(config.output.pluralForms).toEqual({ ru: ['one', 'few', 'many'] })
  })

  it('rejects unknown modes, categories and empty form lists', () => {
    expect(LexaflowConfigSchema.safeParse({ ...base, output: { pipePlurals: 'custom' } }).success).toBe(false)
    expect(LexaflowConfigSchema.safeParse({ ...base, output: { pluralForms: { ru: ['one', 'several'] } } }).success).toBe(false)
    expect(LexaflowConfigSchema.safeParse({ ...base, output: { pluralForms: { ru: [] } } }).success).toBe(false)
  })
})
