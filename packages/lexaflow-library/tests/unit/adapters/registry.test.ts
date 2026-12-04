import { AiConfigSchema } from '../../../src/adapters/ai/schema.js'
import { describe, it, expect, vi } from 'vitest'

vi.mock('deepl-node', () => ({
  Translator: vi.fn(function () {
    return {
      translateText: vi.fn(),
      getUsage: vi.fn(),
    }
  }),
}))

import { adapterCapabilities, resolveAdapter } from '../../../src/adapters/registry.js'
import { DeepLAdapter } from '../../../src/adapters/deepl/adapter.js'
import { AiAdapter } from '../../../src/adapters/ai/adapter.js'
import { RequestPlanner } from '../../../src/adapters/ai/plan.js'
import { ConfigError } from '../../../src/core/errors.js'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { parseEnvResolvedConfig, resolveConfig } from '../../../src/config/resolve.js'
import type { AdapterConfig, LexaflowConfig } from '../../../src/types/config.js'
import type { TranslationAdapter } from '../../../src/types/adapter.js'

const defaults = buildDefaultConfig()
const minimalConfig: AdapterConfig = {
  ...defaults,
  targetLocales: ['de'],
  sourceFiles: ['en.json'],
  translation: { ...defaults.translation, concurrency: 3 },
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
    includeKeyContext: false,
  },
}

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

  it.each(['unknown', 'constructor', 'toString', '__proto__'])('rejects unregistered adapter %s', name => {
    expect(() => resolveAdapter(name, minimalConfig)).toThrow(ConfigError)
    expect(() => resolveAdapter(name, minimalConfig)).toThrow('Unknown adapter. Available: deepl, ai')
    expect(adapterCapabilities(name)).toBeUndefined()
  })

  it('throws when deepl config missing', () => {
    const configWithoutDeepL = { ...minimalConfig, deepl: undefined }
    expect(() => resolveAdapter('deepl', configWithoutDeepL)).toThrow(
      'requires "deepl.apiKey" configuration',
    )
  })

  it('throws AI_PROVIDER_UNRESOLVED when no provider is configured', () => {
    vi.stubEnv('LEXAFLOW_AI_PROVIDER', '')
    expect(() => resolveAdapter('ai', { ...minimalConfig, ai: undefined })).toThrow(
      /^AI_PROVIDER_UNRESOLVED/,
    )
    vi.unstubAllEnvs()
  })

  it('resolves ai.providers and falls back to the provider env key', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'from-env')
    const adapter = resolveAdapter('ai', {
      ...minimalConfig,
      ai: { provider: 'anthropic', providers: { anthropic: { model: 'claude-haiku-5-5' }, openai: { apiKey: '$UNSET_OPENAI_KEY' } } },
    })
    expect(adapter).toBeInstanceOf(AiAdapter)
    vi.unstubAllEnvs()
  })

  it('validates AI config and resolves AiAdapter', () => {
    expect(() => resolveAdapter('ai', {
      ...minimalConfig,
      ai: { provider: 'google', apiKey: '' },
    })).toThrow(ConfigError)

    expect(() => resolveAdapter('ai', {
      ...minimalConfig,
      ai: { providers: { google: { apiKey: 'secret' } } },
    })).toThrow(ConfigError)

    const adapter = resolveAdapter('ai', {
      ...minimalConfig,
      ai: { provider: 'google', apiKey: 'secret' },
    })
    expect(adapter).toBeInstanceOf(AiAdapter)
    expect(adapter.name).toBe('ai')
  })

  it('wires vue-i18n syntax protection and the CLDR pipe plural rule from the output config', () => {
    const aiConfig = (outputFormat: LexaflowConfig['outputFormat'], pipePlurals?: 'source' | 'cldr'): LexaflowConfig => ({
      ...minimalConfig,
      outputFormat,
      output: { ...minimalConfig.output, ...(pipePlurals ? { pipePlurals } : {}) },
      ai: AiConfigSchema.parse({ provider: 'google', apiKey: 'secret' }),
    })
    const wiring = (config: LexaflowConfig) => {
      const adapter = resolveAdapter('ai', config)
      const planner: unknown = Reflect.get(adapter, 'planner')
      const instructions = planner instanceof RequestPlanner ? planner.instructionsFor('de').translation : undefined
      return {
        cldrRule: typeof instructions === 'string' && instructions.includes('for each listed plural category of the target language'),
        pipeRule: typeof instructions === 'string' && instructions.includes('separates the plural forms'),
        protect: Reflect.get(adapter, 'protectVueI18nSyntax'),
      }
    }

    expect(wiring(aiConfig('vue-i18n', 'cldr'))).toEqual({ cldrRule: true, pipeRule: true, protect: true })
    expect(wiring(aiConfig('nuxt-i18n'))).toEqual({ cldrRule: false, pipeRule: true, protect: true })
    expect(wiring(aiConfig('i18next', 'cldr'))).toEqual({ cldrRule: false, pipeRule: false, protect: false })
  })

  it('lets LEXAFLOW_AI_PROVIDER override ai.provider in a raw config', () => {
    vi.stubEnv('LEXAFLOW_AI_PROVIDER', 'anthropic')
    vi.stubEnv('ANTHROPIC_API_KEY', '')
    expect(() => resolveAdapter('ai', {
      ...minimalConfig,
      ai: { provider: 'google', apiKey: 'secret' },
    })).toThrow(/AI_KEY_MISSING.*ANTHROPIC_API_KEY/)
    vi.unstubAllEnvs()
  })

  it('keeps the provider the loader selected', () => {
    vi.stubEnv('LEXAFLOW_AI_PROVIDER', 'anthropic')
    vi.stubEnv('ANTHROPIC_API_KEY', '')
    const config = parseEnvResolvedConfig({
      ...buildDefaultConfig(),
      targetLocales: ['de'],
      sourceFiles: ['en.json'],
      outputFormat: 'vue-i18n',
      adapter: 'ai',
      ai: { provider: 'google', apiKey: 'secret' },
    }, undefined, { aiProviderSelected: true })
    expect(resolveAdapter('ai', resolveConfig({ ...config }))).toBeInstanceOf(AiAdapter)
    vi.unstubAllEnvs()
  })

  it('resolves an escaped flat apiKey once in createEngine configs', () => {
    vi.stubEnv('LEXAFLOW_AI_PROVIDER', '')
    const config = resolveConfig({
      ...buildDefaultConfig(),
      targetLocales: ['de'],
      sourceFiles: ['en.json'],
      outputFormat: 'vue-i18n',
      adapter: 'ai',
      ai: { provider: 'google', apiKey: '$$LITERAL_KEY' },
    })
    expect(() => resolveAdapter('ai', config)).not.toThrow()
    vi.unstubAllEnvs()
  })

  it('throws AI_KEY_MISSING when an API provider has no key', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', undefined)
    try {
      expect(() => resolveAdapter('ai', {
        ...minimalConfig,
        ai: { provider: 'anthropic' },
      })).toThrow(/AI_KEY_MISSING.*ANTHROPIC_API_KEY/)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
