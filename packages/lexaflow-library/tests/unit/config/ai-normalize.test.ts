import { describe, expect, it } from 'vitest'
import { normalizeAiFileConfig } from '../../../src/config/ai-normalize.js'
import { ConfigError } from '../../../src/core/errors.js'

describe('normalizeAiFileConfig', () => {
  it('returns undefined without an ai section', () => {
    expect(normalizeAiFileConfig(undefined)).toBeUndefined()
  })

  it('moves shorthand into providers[provider]', () => {
    expect(normalizeAiFileConfig({ provider: 'google', model: 'm', apiKey: '$K', reasoning: 'low' })).toEqual({
      provider: 'google',
      reasoning: 'low',
      providers: { google: { model: 'm', apiKey: '$K' } },
    })
  })

  it('moves all four shorthand fields and removes them from the top level', () => {
    const result = normalizeAiFileConfig({ provider: 'mistral', model: 'm', reviewModel: 'r', apiKey: 'k', tier: 'paid' })

    expect(result).toEqual({
      provider: 'mistral',
      providers: { mistral: { model: 'm', reviewModel: 'r', apiKey: 'k', tier: 'paid' } },
    })
    expect(result).not.toHaveProperty('model')
    expect(result).not.toHaveProperty('reviewModel')
    expect(result).not.toHaveProperty('apiKey')
    expect(result).not.toHaveProperty('tier')
  })

  it('lets explicit providers[provider] values win over shorthand', () => {
    expect(normalizeAiFileConfig({
      provider: 'google',
      model: 'shorthand',
      apiKey: '$SHORT',
      providers: { google: { model: 'explicit', batchSize: 10 }, openai: { model: 'gpt' } },
    })).toEqual({
      provider: 'google',
      providers: {
        google: { model: 'explicit', apiKey: '$SHORT', batchSize: 10 },
        openai: { model: 'gpt' },
      },
    })
  })

  it('throws ConfigError naming the shorthand fields when provider is missing', () => {
    expect(() => normalizeAiFileConfig({ model: 'm', apiKey: 'k' })).toThrow(ConfigError)
    expect(() => normalizeAiFileConfig({ model: 'm', apiKey: 'k' })).toThrow(/"ai\.model", "ai\.apiKey".*ai\.provider/)
  })

  it('leaves configs without shorthand unchanged', () => {
    const ai = { providers: { anthropic: { apiKey: '$ANTHROPIC_API_KEY' } }, temperature: 0.5 }
    expect(normalizeAiFileConfig(ai)).toEqual(ai)
    expect(normalizeAiFileConfig({ provider: 'openai' })).toEqual({ provider: 'openai' })
  })

  it('passes $VAR strings through untouched', () => {
    expect(normalizeAiFileConfig({
      provider: 'anthropic',
      apiKey: '$UNSET_VARIABLE_FOR_TEST',
      providers: { openai: { apiKey: '${OTHER_UNSET}' } },
    })).toEqual({
      provider: 'anthropic',
      providers: {
        anthropic: { apiKey: '$UNSET_VARIABLE_FOR_TEST' },
        openai: { apiKey: '${OTHER_UNSET}' },
      },
    })
  })

  it('throws ConfigError for invalid input', () => {
    expect(() => normalizeAiFileConfig({ providers: { cohere: {} } })).toThrow(ConfigError)
    expect(() => normalizeAiFileConfig({ providers: { cohere: {} } })).toThrow(/ai\.providers: Unknown provider "cohere"/)
    expect(() => normalizeAiFileConfig('google')).toThrow(ConfigError)
  })
})
