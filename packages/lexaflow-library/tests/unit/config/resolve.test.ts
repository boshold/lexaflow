import { afterEach, describe, expect, it } from 'vitest'
import { resolveConfig } from '../../../src/config/resolve.js'
import { ConfigError } from '../../../src/core/errors.js'

const baseConfig = {
  targetLocales: ['de'],
  sourceFiles: ['translations/**/*.json'],
  outputFormat: 'vue-i18n' as const,
  adapter: 'deepl',
}

describe('resolveConfig', () => {
  const originalKey = process.env.TEST_DEEPL_KEY

  afterEach(() => {
    if (originalKey === undefined) delete process.env.TEST_DEEPL_KEY
    else process.env.TEST_DEEPL_KEY = originalKey
  })

  it('resolves environment references before validation', () => {
    process.env.TEST_DEEPL_KEY = 'secret-key'
    const config = resolveConfig({ ...baseConfig, deepl: { apiKey: '$TEST_DEEPL_KEY' } })
    expect(config.deepl?.apiKey).toBe('secret-key')
  })

  it('keeps env references in unused deepl and ai.providers sections for the ai adapter', () => {
    delete process.env.TEST_DEEPL_KEY
    const config = resolveConfig({
      ...baseConfig,
      adapter: 'ai',
      deepl: { apiKey: '$TEST_DEEPL_KEY' },
      ai: { provider: 'codex', providers: { openai: { apiKey: '$TEST_UNSET_OPENAI_KEY' } } },
    })
    expect(config.deepl?.apiKey).toBe('$TEST_DEEPL_KEY')
    expect(config.ai?.providers?.openai?.apiKey).toBe('$TEST_UNSET_OPENAI_KEY')
  })

  it('formats validation issues as ConfigError', () => {
    const resolve = () => resolveConfig({ ...baseConfig, deepl: { apiKey: 'key' }, translation: { maxCost: 0 } })
    expect(resolve).toThrowError(ConfigError)
    expect(resolve).toThrowError(/Invalid lexaflow config:\n  - translation\.maxCost:/)
  })

  it('requires deepl config when the default adapter is used', () => {
    const { adapter: _adapter, ...withoutAdapter } = baseConfig
    const resolve = () => resolveConfig(withoutAdapter)
    expect(resolve).toThrowError(ConfigError)
    expect(resolve).toThrowError(/  - deepl: Required when adapter is "deepl"/)
  })

  it('reports missing environment variables with their config path', () => {
    delete process.env.TEST_DEEPL_KEY
    expect(() => resolveConfig({ ...baseConfig, deepl: { apiKey: '$TEST_DEEPL_KEY' } }))
      .toThrowError('Invalid lexaflow config:\n  - deepl.apiKey: environment variable "TEST_DEEPL_KEY" is not set')
  })

  it('accepts optional translation controls without defaulting them', () => {
    const config = resolveConfig({
      ...baseConfig,
      deepl: { apiKey: 'key' },
      translation: { maxCost: 2, fillPluralForms: true },
    })
    expect(config.translation.maxCost).toBe(2)
    expect(config.translation.fillPluralForms).toBe(true)
  })

  it('does not resolve escaped values again', () => {
    process.env.literal = 'secret'
    const config = resolveConfig({ ...baseConfig, deepl: { apiKey: '$$literal' } })
    const resolvedAgain = resolveConfig({ ...config })
    expect(resolvedAgain.deepl?.apiKey).toBe('$literal')
    delete process.env.literal
  })

  it('rejects a hand-written locale that is not a target locale', () => {
    const resolve = () => resolveConfig({ ...baseConfig, deepl: { apiKey: 'key' }, handWrittenLocales: ['de', 'fr'] })
    expect(resolve).toThrowError(ConfigError)
    expect(resolve).toThrowError('handWrittenLocales.1: "fr" is not in targetLocales')
  })

  it('accepts hand-written locales that are target locales', () => {
    expect(resolveConfig({ ...baseConfig, deepl: { apiKey: 'key' }, handWrittenLocales: ['de'] }).handWrittenLocales).toEqual(['de'])
  })
})
