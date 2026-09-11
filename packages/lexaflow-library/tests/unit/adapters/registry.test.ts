import { describe, it, expect, vi } from 'vitest'

vi.mock('deepl-node', () => ({
  Translator: vi.fn(function () {
    return {
      translateText: vi.fn(),
      getUsage: vi.fn(),
    }
  }),
}))

import { resolveAdapter } from '../../../src/adapters/registry.js'
import { DeepLAdapter } from '../../../src/adapters/deepl/adapter.js'
import { AiAdapter } from '../../../src/adapters/ai/adapter.js'
import { ConfigError } from '../../../src/core/errors.js'
import type { LexaflowConfig } from '../../../src/types/config.js'
import type { TranslationAdapter } from '../../../src/types/adapter.js'

const minimalConfig = {
  sourceLocale: 'en',
  targetLocales: ['de'],
  sourceFiles: ['en.json'],
  outputFormat: 'vue-i18n',
  outputDir: 'locales',
  lockFile: '.lexaflow-lock.json',
  interpolation: { prefix: '{{', suffix: '}}' },
  contextSeparator: ' > ',
  output: { namespaceMode: 'merge', indent: 2, sortKeys: true },
  watch: { debounce: 500 },
  translation: { concurrency: 3, retries: 3, failureMode: 'continue' },
  validation: {
    keyCollisions: true,
    crossFileCollisions: true,
    requiredSuffixes: [],
    orphanedKeys: 'warn',
    dollarCheck: true,
    consistentInterpolation: true,
  },
  adapter: 'deepl',
  deepl: {
    apiKey: 'test-key',
    freeApi: false,
    modelType: 'quality_optimized',
    formality: 'prefer_more',
    formalityPerLocale: {},
    splitSentences: '0',
    glossaryIds: {},
    customInstructions: [],
    batchSize: 50,
  },
} as unknown as LexaflowConfig

describe('resolveAdapter', () => {
  it('"deepl" resolves to DeepLAdapter', () => {
    const adapter = resolveAdapter('deepl', minimalConfig)
    expect(adapter).toBeInstanceOf(DeepLAdapter)
    expect(adapter.name).toBe('deepl')
  })

  it('object passed through unchanged', () => {
    const custom: TranslationAdapter = {
      name: 'custom',
      translateBatch: vi.fn(),
      checkStatus: vi.fn(),
      validateConfig: vi.fn(),
    }
    const result = resolveAdapter(custom, minimalConfig)
    expect(result).toBe(custom)
    expect(result.name).toBe('custom')
  })

  it('unknown string throws', () => {
    expect(() => resolveAdapter('unknown', minimalConfig)).toThrow('Unknown adapter')
  })

  it('throws when deepl config missing', () => {
    const configWithoutDeepL = { ...minimalConfig, deepl: undefined }
    expect(() => resolveAdapter('deepl', configWithoutDeepL as LexaflowConfig)).toThrow(
      'requires "deepl" configuration',
    )
  })

  it('throws clearly when AI config is missing', () => {
    expect(() => resolveAdapter('ai', { ...minimalConfig, ai: undefined } as LexaflowConfig)).toThrow(
      'AI adapter requires "ai" configuration section',
    )
  })

  it('validates AI config and resolves AiAdapter', () => {
    expect(() => resolveAdapter('ai', {
      ...minimalConfig,
      ai: { provider: 'google', apiKey: '' },
    } as LexaflowConfig)).toThrow(ConfigError)

    const validateConfig = vi.spyOn(AiAdapter.prototype, 'validateConfig')
    const aiConfig = { provider: 'google' as const, apiKey: 'secret' }
    const adapter = resolveAdapter('ai', {
      ...minimalConfig,
      ai: aiConfig,
    } as LexaflowConfig)
    expect(adapter).toBeInstanceOf(AiAdapter)
    expect(adapter.name).toBe('ai')
    expect(validateConfig).toHaveBeenCalledWith(aiConfig)
  })
})
