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
  it('allows a source-only project with no target locales', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...minimalConfig,
      targetLocales: [],
    })
    expect(result.success).toBe(true)
  })

  it.each([
    { translation: { concurrency: 1.5 } },
    { translation: { retries: 0.5 } },
    { deepl: { batchSize: 2.5 } },
    { output: { indent: 1.25 } },
  ])('requires whole numbers for count settings: %j', override => {
    expect(LexaflowConfigSchema.safeParse({ ...minimalConfig, ...override }).success).toBe(false)
  })

  it('reports the option path, offending placeholder and valid names', () => {
    const options = { source: { path: '{outputDir}/{lang-code}.json' }, output: { path: '{locale}/{}.json' }, handWrittenLocales: ['de', 'fr'] }
    const issues = LexaflowConfigSchema.safeParse({ ...minimalConfig, ...options }).error?.issues
    expect(issues?.map(({ code, path, message }) => ({ code, path, message }))).toEqual([
      { code: 'custom', path: ['source', 'path'], message: 'unknown placeholder {outputDir}; allowed: {namespace}, {locale}' },
      { code: 'custom', path: ['source', 'path'], message: 'unknown placeholder {lang-code}; allowed: {namespace}, {locale}' },
      { code: 'custom', path: ['output', 'path'], message: 'unknown placeholder {}; allowed: {outputDir}, {namespace}, {locale}' },
      { code: 'custom', path: ['handWrittenLocales', 1], message: '"fr" is not in targetLocales' },
    ])
  })

  it.each(['{outputDir}/{locale}/oops{foo.json', '{locale}/oops}.json', '{{locale}}.json'])('rejects unbalanced path pattern %s', path => {
    expect(LexaflowConfigSchema.safeParse({ ...minimalConfig, output: { path } }).error?.issues[0])
      .toMatchObject({ path: ['output', 'path'], message: 'unmatched brace in path pattern' })
  })

  it('rejects duplicate plural categories before runtime group construction', () => {
    const output = { pluralForms: { de: ['one', 'other', 'one'] } }
    expect(LexaflowConfigSchema.safeParse({ ...minimalConfig, output }).error?.issues).toMatchObject([
      { path: ['output', 'pluralForms', 'de'], message: 'plural categories must be unique' },
    ])
  })

  it('runs each target locale once, in configured order', () => {
    const config = LexaflowConfigSchema.parse({ ...minimalConfig, targetLocales: ['fr', 'de', 'fr', 'de-CH'] })
    expect(config.targetLocales).toEqual(['fr', 'de', 'de-CH'])
  })

  it('keeps per-locale link fallback order while dropping repeated locale names', () => {
    const validation = { linkFallbackLocales: { fr: ['en', 'de', 'en', 'fr-CA', 'de'], 'de-CH': [] } }
    const config = LexaflowConfigSchema.parse({ ...minimalConfig, validation })
    expect(config.validation.linkFallbackLocales).toEqual({ fr: ['en', 'de', 'fr-CA'], 'de-CH': [] })
  })

  it.each([
    { outputFormat: 'nuxt-i18n', htmlMessages: undefined, expected: 'reject' },
    { outputFormat: 'nuxt-i18n', htmlMessages: 'allow', expected: 'allow' },
    { outputFormat: 'vue-i18n', htmlMessages: 'reject', expected: 'reject' },
    { outputFormat: 'i18next', htmlMessages: undefined, expected: 'allow' },
  ])('honors HTML policy for $outputFormat with $htmlMessages', ({ outputFormat, htmlMessages, expected }) => {
    const config = LexaflowConfigSchema.parse({ ...minimalConfig, outputFormat, validation: { htmlMessages } })
    expect(config.validation.htmlMessages).toBe(expected)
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

  it('rejects malformed custom adapters while loading config', () => {
    const valid = { name: 'custom', translateBatch() {}, checkStatus() {}, validateConfig() {} }
    for (const adapter of [null, 4, [], {}, ...Object.keys(valid).map(key => ({ ...valid, [key]: false }))]) {
      const parsed = LexaflowConfigSchema.safeParse({ ...minimalConfig, adapter })
      expect(parsed.success).toBe(false)
      if (!parsed.success) expect(parsed.error.issues[0]?.path).toEqual(['adapter'])
    }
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
    expect(result.adapter).toMatchObject({ customProp: 'preserved' })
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
  it('accepts an empty API key before adapter construction', () => {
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

describe('TranslationLockSchema grouped edge cases', () => {
  it('accepts an empty grouped lock', () => {
    expect(TranslationLockSchema.parse({ version: 8, revision: 0, groups: {} })).toEqual({ version: 8, revision: 0, groups: {} })
  })

  it.each([
    { version: 8, groups: {} },
    { version: 8, revision: -1, groups: {} },
    { version: 8, revision: 0 },
    { version: 7, entries: {} },
    { version: 8, revision: 0, groups: { invalid: { targets: {} } } },
  ])('rejects malformed grouped state %j', value => {
    expect(TranslationLockSchema.safeParse(value).success).toBe(false)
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

  it('options array contains exactly 17 reserved keys', () => {
    expect(ReservedDollarKeys.options).toHaveLength(17)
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
