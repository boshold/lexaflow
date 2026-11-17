import { describe, it, expect } from 'vitest'
import { LexaflowConfigSchema, DeepLConfigSchema, AiConfigSchema } from '../../src/config/schema.js'
import {
  DEFAULT_SOURCE_LOCALE,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_LOCK_FILE,
  DEFAULT_CONTEXT_SEPARATOR,
  DEFAULT_INTERPOLATION,
  DEFAULT_OUTPUT,
  DEFAULT_WATCH,
  DEFAULT_TRANSLATION,
  DEFAULT_VALIDATION,
  DEFAULT_AI,
} from '../../src/config/defaults.js'
import type { LexaflowConfig, DeepLConfig, AiConfig } from '../../src/types/config.js'

const minimalConfig = {
  targetLocales: ['de', 'fr'],
  sourceFiles: ['translations/**/*.json'],
  outputFormat: 'vue-i18n' as const,
  deepl: { apiKey: 'test-key' },
}

describe('schema defaults match config/defaults.ts constants', () => {
  it('sourceLocale default matches DEFAULT_SOURCE_LOCALE', () => {
    const parsed = LexaflowConfigSchema.parse(minimalConfig)
    expect(parsed.sourceLocale).toBe(DEFAULT_SOURCE_LOCALE)
  })

  it('outputDir default matches DEFAULT_OUTPUT_DIR', () => {
    const parsed = LexaflowConfigSchema.parse(minimalConfig)
    expect(parsed.outputDir).toBe(DEFAULT_OUTPUT_DIR)
  })

  it('lockFile default matches DEFAULT_LOCK_FILE', () => {
    const parsed = LexaflowConfigSchema.parse(minimalConfig)
    expect(parsed.lockFile).toBe(DEFAULT_LOCK_FILE)
  })

  it('contextSeparator default matches DEFAULT_CONTEXT_SEPARATOR', () => {
    const parsed = LexaflowConfigSchema.parse(minimalConfig)
    expect(parsed.contextSeparator).toBe(DEFAULT_CONTEXT_SEPARATOR)
  })

  it('interpolation defaults match DEFAULT_INTERPOLATION', () => {
    const parsed = LexaflowConfigSchema.parse(minimalConfig)
    expect(parsed.interpolation).toEqual(DEFAULT_INTERPOLATION)
  })

  it('output defaults match DEFAULT_OUTPUT', () => {
    const parsed = LexaflowConfigSchema.parse(minimalConfig)
    expect(parsed.output).toEqual(DEFAULT_OUTPUT)
  })

  it('watch defaults match DEFAULT_WATCH', () => {
    const parsed = LexaflowConfigSchema.parse(minimalConfig)
    expect(parsed.watch).toEqual(DEFAULT_WATCH)
  })

  it('translation defaults match DEFAULT_TRANSLATION', () => {
    const parsed = LexaflowConfigSchema.parse(minimalConfig)
    expect(parsed.translation).toEqual(DEFAULT_TRANSLATION)
  })

  it('validation defaults match DEFAULT_VALIDATION', () => {
    const parsed = LexaflowConfigSchema.parse(minimalConfig)
    expect(parsed.validation).toEqual({ ...DEFAULT_VALIDATION, linkFallbackLocales: {}, htmlMessages: 'allow' })
  })
})

describe('parsed schema output satisfies LexaflowConfig type', () => {
  it('parsed result is assignable to LexaflowConfig', () => {
    const parsed = LexaflowConfigSchema.parse(minimalConfig)
    const config: LexaflowConfig = parsed
    expect(config.sourceLocale).toBe('en')
    expect(config.targetLocales).toEqual(['de', 'fr'])
  })

  it('parsed DeepL result is assignable to DeepLConfig', () => {
    const parsed = DeepLConfigSchema.parse({ apiKey: 'test-key' })
    const config: DeepLConfig = parsed
    expect(config.apiKey).toBe('test-key')
    expect(config.batchSize).toBe(50)
  })

  it('AI schema defaults match DEFAULT_AI and satisfy AiConfig', () => {
    const parsed = AiConfigSchema.parse({ provider: 'google', apiKey: 'secret' })
    const config: AiConfig = parsed
    const { provider, apiKey, ...defaults } = config
    expect({ provider, apiKey }).toEqual({ provider: 'google', apiKey: 'secret' })
    expect(defaults).toEqual(DEFAULT_AI)
  })
})

describe('full config roundtrip from concept docs §4', () => {
  it('parses the exact config from functional concept §4', () => {
    const conceptConfig = {
      sourceLocale: 'en',
      targetLocales: ['de', 'fr', 'es', 'ja'],
      sourceFiles: ['translations/**/*.json'],
      outputFormat: 'vue-i18n' as const,
      outputDir: 'locales',
      lockFile: '.lexaflow-lock.json',
      interpolation: { prefix: '{{', suffix: '}}' },
      contextSeparator: ' > ',
      output: { namespaceMode: 'merge' as const, indent: 2, sortKeys: true },
      watch: { debounce: 500 },
      translation: { concurrency: 1, retries: 3, failureMode: 'continue' as const },
      validation: {
        keyCollisions: true,
        crossFileCollisions: true,
        requiredSuffixes: [] as string[],
        orphanedKeys: 'warn' as const,
        dollarCheck: true,
        consistentInterpolation: true,
      },
      adapter: 'deepl',
      deepl: {
        apiKey: '$DEEPL_API_KEY',
        freeApi: false,
        modelType: 'quality_optimized' as const,
        formality: 'prefer_more' as const,
        formalityPerLocale: { es: 'prefer_less' },
        splitSentences: '0' as const,
        glossaryIds: { de: 'abc-123' },
        customInstructions: ['UI strings for a SaaS app'],
        batchSize: 50,
      },
    }

    const parsed = LexaflowConfigSchema.parse(conceptConfig)
    const config: LexaflowConfig = parsed

    expect(config.targetLocales).toEqual(['de', 'fr', 'es', 'ja'])
    expect(config.deepl?.apiKey).toBe('$DEEPL_API_KEY')
    expect(config.deepl?.glossaryIds).toEqual({ de: 'abc-123' })
    expect(config.deepl?.formalityPerLocale).toEqual({ es: 'prefer_less' })
  })
})

describe('public exports from index.ts', () => {
  it('re-exports all schemas', async () => {
    const index = await import('../../src/index.js')
    expect(index.LexaflowConfigSchema).toBeDefined()
    expect(index.DeepLConfigSchema).toBeDefined()
    expect(index.AiConfigSchema).toBeDefined()
    expect(index.TranslationLockSchema).toBeDefined()
    expect(index.ReservedDollarKeys).toBeDefined()
  })

  it('re-exports defineConfig', async () => {
    const index = await import('../../src/index.js')
    expect(index.defineConfig).toBeTypeOf('function')
  })

  it('re-exports createLogger', async () => {
    const index = await import('../../src/index.js')
    expect(index.createLogger).toBeTypeOf('function')
  })

  it('re-exports all default constants', async () => {
    const index = await import('../../src/index.js')
    expect(index.DEFAULT_SOURCE_LOCALE).toBe('en')
    expect(index.DEFAULT_OUTPUT_DIR).toBe('locales')
    expect(index.DEFAULT_LOCK_FILE).toBe('.lexaflow-lock.json')
    expect(index.DEFAULT_CONTEXT_SEPARATOR).toBe(' > ')
    expect(index.DEFAULT_INTERPOLATION).toBeDefined()
    expect(index.DEFAULT_OUTPUT).toBeDefined()
    expect(index.DEFAULT_WATCH).toBeDefined()
    expect(index.DEFAULT_TRANSLATION).toBeDefined()
    expect(index.DEFAULT_VALIDATION).toBeDefined()
    expect(index.DEFAULT_AI).toEqual(DEFAULT_AI)
  })
})
