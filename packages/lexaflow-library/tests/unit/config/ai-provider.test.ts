import { afterEach, describe, expect, it } from 'vitest'
import { PROVIDER_INFO } from '../../../src/adapters/ai/provider-info.js'
import { normalizeAiFileConfig } from '../../../src/config/ai-normalize.js'
import { resolveAiProvider } from '../../../src/config/ai-provider.js'
import { ConfigError } from '../../../src/core/errors.js'
import type { AiFileConfig } from '../../../src/types/config.js'

const keys = { GOOGLE_AI_TOKEN: 'g-key', MISTRAL_AI_TOKEN: 'm-key', ANTHROPIC_API_KEY: 'a-key', OPENAI_API_KEY: 'o-key' }

function resolved(ai: AiFileConfig, input: Parameters<typeof resolveAiProvider>[1] = {}) {
  const result = resolveAiProvider(ai, { env: keys, ...input })
  if (!result.resolved) throw new Error('expected resolved result')
  return result
}

describe('resolveAiProvider', () => {
  describe('provider precedence', () => {
    const ai: AiFileConfig = { provider: 'google' }

    it('prefers the flag', () => {
      const { selection } = resolved(ai, { provider: 'openai', env: { ...keys, LEXAFLOW_AI_PROVIDER: 'mistral' } })
      expect(selection).toMatchObject({ provider: 'openai', source: 'flag' })
    })

    it('uses LEXAFLOW_AI_PROVIDER over config', () => {
      const { selection } = resolved(ai, { env: { ...keys, LEXAFLOW_AI_PROVIDER: 'mistral' } })
      expect(selection).toMatchObject({ provider: 'mistral', source: 'env' })
    })

    it('reports local when the local file set provider', () => {
      const { selection } = resolved(ai, { sources: { local: { provider: 'google' }, shared: { provider: 'openai' } } })
      expect(selection).toMatchObject({ provider: 'google', source: 'local' })
    })

    it('reports shared otherwise', () => {
      expect(resolved(ai).selection).toMatchObject({ provider: 'google', source: 'shared' })
      expect(resolved(ai, { sources: { local: {}, shared: ai } }).selection.source).toBe('shared')
    })

    it('reports picker when the provider came from the picker', () => {
      const { selection } = resolved({}, { provider: 'google', providerSource: 'picker' })
      expect(selection).toMatchObject({ provider: 'google', source: 'picker' })
    })

    it('ignores empty flag and env values', () => {
      const { selection } = resolved(ai, { provider: '', env: { ...keys, LEXAFLOW_AI_PROVIDER: '' } })
      expect(selection.source).toBe('shared')
    })
  })

  describe('model precedence', () => {
    const ai: AiFileConfig = { provider: 'google', providers: { google: { model: 'config-model' } } }

    it('prefers the flag', () => {
      const result = resolved(ai, { model: 'flag-model', env: { ...keys, LEXAFLOW_AI_MODEL: 'env-model' } })
      expect(result.config.model).toBe('flag-model')
      expect(result.selection.modelSource).toBe('flag')
    })

    it('uses LEXAFLOW_AI_MODEL over config', () => {
      const result = resolved(ai, { env: { ...keys, LEXAFLOW_AI_MODEL: 'env-model' } })
      expect(result.config.model).toBe('env-model')
      expect(result.selection.modelSource).toBe('env')
    })

    it('uses providers[p].model', () => {
      const result = resolved(ai)
      expect(result.config.model).toBe('config-model')
      expect(result.selection.modelSource).toBe('config')
    })

    it('leaves the model unset for the provider default', () => {
      const result = resolved({ provider: 'google' })
      expect(result.config).not.toHaveProperty('model')
      expect(result.selection.modelSource).toBe('default')
    })

    it('does not use another provider\'s model', () => {
      const result = resolved(ai, { provider: 'openai' })
      expect(result.config).not.toHaveProperty('model')
    })
  })

  describe('api key', () => {
    it('resolves an env reference in providers[p].apiKey', () => {
      const ai: AiFileConfig = { provider: 'anthropic', providers: { anthropic: { apiKey: '$MY_KEY' } } }
      expect(resolved(ai, { env: { MY_KEY: 'from-ref' } }).config.apiKey).toBe('from-ref')
    })

    it('prefers a literal providers[p].apiKey over the conventional env var', () => {
      const ai: AiFileConfig = { provider: 'anthropic', providers: { anthropic: { apiKey: 'literal' } } }
      expect(resolved(ai).config.apiKey).toBe('literal')
    })

    it('falls back to the conventional env var', () => {
      expect(resolved({ provider: 'openai' }).config.apiKey).toBe('o-key')
    })

    it('throws AI_KEY_MISSING naming the env var', () => {
      const run = () => resolveAiProvider({ provider: 'openai' }, { env: {} })
      expect(run).toThrow(ConfigError)
      expect(run).toThrow(/^AI_KEY_MISSING: .*OPENAI_API_KEY/)
    })

    it('throws AI_KEY_MISSING naming the reference when it resolves to an empty value', () => {
      const ai: AiFileConfig = { provider: 'anthropic', providers: { anthropic: { apiKey: '$MY_KEY' } } }
      const run = () => resolveAiProvider(ai, { env: { MY_KEY: '', ANTHROPIC_API_KEY: 'other' } })
      expect(run).toThrow(ConfigError)
      expect(run).toThrow(/^AI_KEY_MISSING: ai\.providers\.anthropic\.apiKey \("\$MY_KEY"\)/)
    })

    it('throws when a referenced variable of the selected provider is unset', () => {
      const ai: AiFileConfig = { provider: 'anthropic', providers: { anthropic: { apiKey: '$UNSET_KEY' } } }
      expect(() => resolveAiProvider(ai, { env: {} })).toThrow(/ai\.providers\.anthropic\.apiKey.*UNSET_KEY/)
    })
  })

  it('does not resolve env references of other providers', () => {
    const ai: AiFileConfig = {
      provider: 'google',
      providers: { openai: { apiKey: '$UNSET_OPENAI' }, mistral: { model: '$UNSET_MODEL' } },
    }
    expect(resolved(ai).config.provider).toBe('google')
  })

  describe('unknown provider', () => {
    it.each([
      [{ provider: 'cohere' }, {}, '--ai-provider'],
      [{}, { LEXAFLOW_AI_PROVIDER: 'cohere' }, 'LEXAFLOW_AI_PROVIDER'],
    ])('throws AI_PROVIDER_UNKNOWN for %o / %o', (input, env, origin) => {
      const run = () => resolveAiProvider({}, { ...input, env })
      expect(run).toThrow(ConfigError)
      expect(run).toThrow(new RegExp(`^AI_PROVIDER_UNKNOWN: .*"cohere".*${origin}.*google, mistral, anthropic, openai, claude-code, codex`))
    })

  })

  describe('tier env reference', () => {
    it('resolves a deferred $VAR tier after selection', () => {
      const result = resolveAiProvider({ provider: 'google', apiKey: 'k', tier: '$AI_TIER' }, { env: { AI_TIER: 'free' } })
      expect(result).toMatchObject({ resolved: true, config: { tier: 'free' } })
    })

    it('rejects a resolved tier that is not free or paid', () => {
      const run = () => resolveAiProvider({ provider: 'google', apiKey: 'k', tier: '$AI_TIER' }, { env: { AI_TIER: 'pro' } })
      expect(run).toThrow(/ai\.tier/)
    })

    it('rejects a literal tier that is not an env reference', () => {
      expect(() => normalizeAiFileConfig({ tier: 'pro' })).toThrow(ConfigError)
    })
  })

  describe('subscription providers', () => {
    it('resolves codex without an API key, ignoring apiKey/tier and applying its default batch size', () => {
      const result = resolveAiProvider(
        { provider: 'codex', providers: { codex: { apiKey: 'sk-ignored', tier: 'free' } } },
        { env: {} },
      )
      expect(result.resolved).toBe(true)
      if (!result.resolved) return
      expect(result.config.provider).toBe('codex')
      expect(result.config.batchSize).toBe(80)
      expect(result.config).not.toHaveProperty('apiKey')
      expect(result.config).not.toHaveProperty('tier')
    })

    it('resolves claude-code with a configured model', () => {
      const result = resolveAiProvider(
        { provider: 'claude-code', providers: { 'claude-code': { model: 'claude-sonnet-5-5' } } },
        { env: {} },
      )
      expect(result).toMatchObject({ resolved: true, config: { provider: 'claude-code', model: 'claude-sonnet-5-5', batchSize: 40 } })
    })
  })

  it('returns unresolved when no provider is set anywhere', () => {
    expect(resolveAiProvider({ providers: { google: { model: 'x' } } }, { env: keys })).toEqual({ resolved: false })
  })

  describe('flattening', () => {
    it('returns a flat config with provider-independent fields and defaults', () => {
      const ai: AiFileConfig = {
        provider: 'google',
        reasoning: 'low',
        temperature: 0.5,
        glossary: { de: { cart: 'Warenkorb' } },
        providers: {
          google: { model: 'm', reviewModel: 'r', tier: 'paid', reviewReasoning: 'high', rateLimit: { rpm: 5 } },
          openai: { model: 'gpt' },
        },
      }
      expect(resolved(ai).config).toEqual({
        provider: 'google',
        model: 'm',
        reviewModel: 'r',
        apiKey: 'g-key',
        tier: 'paid',
        reasoning: 'low',
        review: true,
        reviewReasoning: 'high',
        temperature: 0.5,
        formality: 'prefer_more',
        formalityPerLocale: {},
        glossary: { de: { cart: 'Warenkorb' } },
        termNotes: {},
        customInstructions: [],
        includeKeyContext: true,
        batchSize: 40,
        echoThreshold: 0.8,
        adaptiveBatch: true,
        promptCache: true,
        rateLimit: { rpm: 5 },
      })
    })

    it('lets provider settings override top-level reasoning and rateLimit', () => {
      const ai: AiFileConfig = {
        provider: 'mistral',
        reasoning: 'none',
        reviewReasoning: 'low',
        rateLimit: { rpm: 10, tpm: 1000 },
        providers: { mistral: { reasoning: 'medium', reviewReasoning: 'high', rateLimit: { rpm: 2 } } },
      }
      expect(resolved(ai).config).toMatchObject({
        reasoning: 'medium',
        reviewReasoning: 'high',
        rateLimit: { rpm: 2, tpm: 1000 },
      })
    })

    it('normalizes flat legacy input itself', () => {
      const { config } = resolved({ provider: 'anthropic', apiKey: 'sk-explicit', model: 'm' }, {
        env: { ANTHROPIC_API_KEY: 'other' },
      })
      expect(config).toMatchObject({ provider: 'anthropic', apiKey: 'sk-explicit', model: 'm' })
    })

    it('does not bind flat legacy shorthand to an overriding provider', () => {
      const { config } = resolved({ provider: 'anthropic', apiKey: 'sk-explicit', model: 'm' }, { provider: 'openai' })
      expect(config).toMatchObject({ provider: 'openai', apiKey: 'o-key' })
      expect(config).not.toHaveProperty('model')
    })

    it('produces the same config for a legacy flat config as the old schema parse', () => {
      const legacy = { provider: 'google', model: 'gemini-x', apiKey: '$GOOGLE_AI_TOKEN', tier: 'free', review: false }
      const normalized = normalizeAiFileConfig(legacy)
      if (!normalized) throw new Error('expected normalized config')
      expect(resolved(normalized).config).toEqual({
        provider: 'google',
        model: 'gemini-x',
        apiKey: 'g-key',
        tier: 'free',
        reasoning: 'none',
        review: false,
        reviewReasoning: 'low',
        temperature: 0.2,
        formality: 'prefer_more',
        formalityPerLocale: {},
        glossary: {},
        termNotes: {},
        customInstructions: [],
        includeKeyContext: true,
        batchSize: 40,
        echoThreshold: 0.8,
        adaptiveBatch: true,
        promptCache: true,
      })
    })

    describe('subscription providers', () => {
      const original = PROVIDER_INFO.openai.kind

      afterEach(() => {
        PROVIDER_INFO.openai.kind = original
      })

      it('drops tier and apiKey', () => {
        PROVIDER_INFO.openai.kind = 'subscription'
        const ai: AiFileConfig = { provider: 'openai', providers: { openai: { apiKey: '$UNSET_SUB_KEY', tier: 'paid' } } }
        const { config } = resolved(ai, { env: {} })
        expect(config).not.toHaveProperty('apiKey')
        expect(config).not.toHaveProperty('tier')
      })

      it('does not require a key', () => {
        PROVIDER_INFO.openai.kind = 'subscription'
        expect(resolved({ provider: 'openai' }, { env: {} }).config).not.toHaveProperty('apiKey')
      })
    })
  })

  describe('batchSize fallback', () => {
    const original = PROVIDER_INFO.google.defaultBatchSize

    afterEach(() => {
      PROVIDER_INFO.google.defaultBatchSize = original
    })

    it('prefers the provider setting', () => {
      PROVIDER_INFO.google.defaultBatchSize = 80
      expect(resolved({ provider: 'google', batchSize: 20, providers: { google: { batchSize: 10 } } }).config.batchSize).toBe(10)
    })

    it('uses the top-level value next', () => {
      PROVIDER_INFO.google.defaultBatchSize = 80
      expect(resolved({ provider: 'google', batchSize: 20 }).config.batchSize).toBe(20)
    })

    it('uses the provider defaultBatchSize next', () => {
      PROVIDER_INFO.google.defaultBatchSize = 80
      expect(resolved({ provider: 'google' }).config.batchSize).toBe(80)
    })

    it('falls back to the global default', () => {
      expect(resolved({ provider: 'google' }).config.batchSize).toBe(40)
    })
  })
})
