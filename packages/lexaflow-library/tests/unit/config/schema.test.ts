import { describe, it, expect } from 'vitest'
import { LexaflowConfigSchema, DeepLConfigSchema, TranslationLockSchema, ReservedDollarKeys } from '../../../src/config/schema.js'
import lockSample from '../../fixtures/log-sample.json'

describe('LexaflowConfigSchema', () => {
  const validMinimalConfig = {
    targetLocales: ['de', 'fr'],
    sourceFiles: ['translations/**/*.json'],
    outputFormat: 'vue-i18n' as const,
    deepl: { apiKey: 'test-key' },
  }

  it('accepts an optional qa section and rejects unknown checks', () => {
    const perLocale = LexaflowConfigSchema.safeParse({ ...validMinimalConfig, qa: { unchangedAllowlist: { '*': ['IBAN'], pl: ['Kran'] }, leftover: { ignore: { es: ['Gabel'] } } } })
    expect(perLocale.success).toBe(true)
    const qa = { lengthRatio: { min: 0.5, max: 2 }, unchangedAllowlist: ['OK'], leftover: { minLength: 6, ignore: ['Kran'] }, severity: { unchanged: 'off', glossary: 'error', capitalization: 'info' } }
    expect(LexaflowConfigSchema.parse({ ...validMinimalConfig, qa }).qa).toEqual(qa)
    expect(LexaflowConfigSchema.parse(validMinimalConfig).qa).toBeUndefined()
    expect(LexaflowConfigSchema.safeParse({ ...validMinimalConfig, qa: { severity: { spelling: 'error' } } }).success).toBe(false)
    const script = { script: { allow: { '*': ['Ω'], ru: ['ЛxМxН'] } }, severity: { script: 'off', encoding: 'error' } }
    expect(LexaflowConfigSchema.parse({ ...validMinimalConfig, qa: script }).qa).toEqual(script)
    expect(LexaflowConfigSchema.safeParse({ ...validMinimalConfig, qa: { script: { allow: 'Ω' } } }).success).toBe(false)
  })

  it('parses valid minimal config with defaults applied', () => {
    const result = LexaflowConfigSchema.parse(validMinimalConfig)

    expect(result.sourceLocale).toBe('en')
    expect(result.outputDir).toBe('locales')
    expect(result.lockFile).toBe('.lexaflow-lock.json')
    expect(result.contextSeparator).toBe(' > ')
    expect(result.interpolation).toEqual({ prefix: '{{', suffix: '}}' })
    expect(result.output).toEqual({ namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false })
    expect(result.watch).toEqual({ debounce: 500 })
    expect(result.translation).toEqual({ concurrency: 1, retries: 3, failureMode: 'continue' })
    expect(result.validation).toEqual({
      keyCollisions: true,
      crossFileCollisions: true,
      requiredSuffixes: [],
      orphanedKeys: 'warn',
      dollarCheck: true,
      consistentInterpolation: true,
    })
    expect(result.adapter).toBe('deepl')
  })

  it('parses full config with overrides', () => {
    const fullConfig = {
      ...validMinimalConfig,
      sourceLocale: 'fr',
      outputDir: 'i18n',
      lockFile: 'custom-lock.json',
      contextSeparator: ' / ',
      interpolation: { prefix: '{', suffix: '}' },
      output: { namespaceMode: 'separate' as const, indent: 4, sortKeys: false },
      watch: { debounce: 1000 },
      translation: { concurrency: 5, retries: 1, failureMode: 'abort' as const },
      validation: {
        keyCollisions: false,
        crossFileCollisions: false,
        requiredSuffixes: ['.label', '.title'],
        orphanedKeys: 'error' as const,
        dollarCheck: false,
        consistentInterpolation: false,
      },
      adapter: 'deepl',
      deepl: { apiKey: 'test-key' },
    }

    const result = LexaflowConfigSchema.parse(fullConfig)

    expect(result.sourceLocale).toBe('fr')
    expect(result.outputDir).toBe('i18n')
    expect(result.output.indent).toBe(4)
    expect(result.translation.failureMode).toBe('abort')
    expect(result.validation.orphanedKeys).toBe('error')
  })

  it('rejects missing required fields', () => {
    expect(() => LexaflowConfigSchema.parse({})).toThrow()
    expect(() => LexaflowConfigSchema.parse({ targetLocales: ['de'] })).toThrow()
    expect(() => LexaflowConfigSchema.parse({
      targetLocales: ['de'],
      sourceFiles: ['*.json'],
    })).toThrow()
  })

  it('rejects invalid outputFormat', () => {
    expect(() => LexaflowConfigSchema.parse({
      ...validMinimalConfig,
      outputFormat: 'invalid',
    })).toThrow()
  })

  it('requires deepl config when deepl adapter is selected', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...validMinimalConfig,
      adapter: 'deepl',
      deepl: undefined,
    })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(['deepl'])
  })

  it('requires ai config when ai adapter is selected', () => {
    const result = LexaflowConfigSchema.safeParse({ ...validMinimalConfig, adapter: 'ai' })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(['ai'])
  })

  it('validates ai with the file-level schema', () => {
    const ai = {
      provider: 'claude-code',
      providers: { google: { apiKey: 'secret', model: 'gemini-x' }, codex: { batchSize: 80 } },
    }
    const result = LexaflowConfigSchema.parse({ ...validMinimalConfig, adapter: 'ai', ai })

    expect(result.ai).toEqual(ai)
  })

  it('accepts an ai section without provider or apiKey', () => {
    const result = LexaflowConfigSchema.safeParse({ ...validMinimalConfig, adapter: 'ai', ai: {} })

    expect(result.success).toBe(true)
  })

  it('rejects unknown keys under ai.providers', () => {
    const result = LexaflowConfigSchema.safeParse({
      ...validMinimalConfig,
      adapter: 'ai',
      ai: { providers: { cohere: {} } },
    })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(['ai', 'providers'])
      expect(result.error.issues[0]?.message).toMatch(/"cohere".*google, mistral, anthropic, openai, claude-code, codex/)
    }
  })

  it('passes a flat resolved ai config unchanged', () => {
    const ai = { provider: 'google', model: 'gemini-x', reviewModel: 'gemini-y', apiKey: 'secret', tier: 'paid' }
    const result = LexaflowConfigSchema.parse({ ...validMinimalConfig, adapter: 'ai', ai })

    expect(result.ai).toEqual(ai)
  })

  it('rejects invalid watch debounce below minimum', () => {
    expect(() => LexaflowConfigSchema.parse({
      ...validMinimalConfig,
      watch: { debounce: 50 },
    })).toThrow()
  })

  it('rejects invalid translation concurrency', () => {
    expect(() => LexaflowConfigSchema.parse({
      ...validMinimalConfig,
      translation: { concurrency: 0 },
    })).toThrow()

    expect(() => LexaflowConfigSchema.parse({
      ...validMinimalConfig,
      translation: { concurrency: 11 },
    })).toThrow()
  })

  it('accepts adapter as custom object', () => {
    const customAdapter = {
      name: 'custom',
      translateBatch: async () => ({ translations: [] }),
      checkStatus: async () => ({ available: true }),
      validateConfig: () => {},
    }

    const result = LexaflowConfigSchema.parse({
      ...validMinimalConfig,
      adapter: customAdapter,
    })

    expect(result.adapter).toBe(customAdapter)
  })
})

describe('DeepLConfigSchema', () => {
  it('parses valid config with defaults', () => {
    const result = DeepLConfigSchema.parse({ apiKey: 'test-key' })

    expect(result.apiKey).toBe('test-key')
    expect(result.freeApi).toBe(false)
    expect(result.modelType).toBe('quality_optimized')
    expect(result.formality).toBe('prefer_more')
    expect(result.splitSentences).toBe('0')
    expect(result.batchSize).toBe(50)
    expect(result.glossaryIds).toEqual({})
    expect(result.customInstructions).toEqual([])
    expect(result.formalityPerLocale).toEqual({})
  })

  it('rejects missing apiKey', () => {
    expect(() => DeepLConfigSchema.parse({})).toThrow()
  })

  it('rejects invalid batchSize', () => {
    expect(() => DeepLConfigSchema.parse({ apiKey: 'key', batchSize: 0 })).toThrow()
    expect(() => DeepLConfigSchema.parse({ apiKey: 'key', batchSize: 51 })).toThrow()
  })
})

describe('TranslationLockSchema', () => {
  it('validates sample lock file', () => {
    const result = TranslationLockSchema.parse(lockSample)

    expect(result.version).toBe(7)
    expect(Object.keys(result.entries)).toHaveLength(2)
    expect(result.entries['common::nav.home::::']?.targets).toHaveProperty('de')
  })

  it('rejects invalid version', () => {
    expect(() => TranslationLockSchema.parse({
      ...lockSample,
      version: 1,
    })).toThrow()
  })

  it('rejects unknown top-level fields such as generatedAt', () => {
    expect(() => TranslationLockSchema.parse({
      ...lockSample,
      generatedAt: '2025-03-07T12:00:00Z',
    })).toThrow()
  })
})

describe('ReservedDollarKeys', () => {
  it('accepts all known reserved keys', () => {
    const knownKeys = [
      '$value', '$context', '$contextOverride', '$example',
      '$one', '$other', '$zero', '$two', '$few', '$many',
      '$male', '$female', '$neutral',
      '$note', '$maxLength',
    ]

    for (const key of knownKeys) {
      expect(ReservedDollarKeys.parse(key)).toBe(key)
    }
  })

  it('rejects unknown dollar keys', () => {
    expect(() => ReservedDollarKeys.parse('$unknown')).toThrow()
    expect(() => ReservedDollarKeys.parse('$custom')).toThrow()
    expect(() => ReservedDollarKeys.parse('value')).toThrow()
  })
})
