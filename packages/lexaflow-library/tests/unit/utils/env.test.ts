import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { resolveEnvVars } from '../../../src/utils/env.js'
import { ConfigError } from '../../../src/core/errors.js'

describe('resolveEnvVars', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('retains glossary keys matching JavaScript property names', () => {
    const glossary = Object.fromEntries([['__proto__', '$TERM'], ['constructor', 'Constructor']])
    const result = resolveEnvVars({ glossary }, [], { TERM: 'Prototype' })
    expect(Object.entries(result.glossary)).toEqual([['__proto__', 'Prototype'], ['constructor', 'Constructor']])
  })

  it('resolves $ENV_VAR string from environment', () => {
    process.env.MY_API_KEY = 'secret-123'
    expect(resolveEnvVars('$MY_API_KEY')).toBe('secret-123')
  })

  it('leaves plain strings unchanged', () => {
    expect(resolveEnvVars('hello world')).toBe('hello world')
  })

  it('leaves strings not starting with $ unchanged', () => {
    expect(resolveEnvVars('regular string')).toBe('regular string')
    expect(resolveEnvVars('')).toBe('')
  })

  it('throws descriptive error for missing env var', () => {
    delete process.env.MISSING_VAR
    expect(() => resolveEnvVars({ ai: { apiKey: '$MISSING_VAR' } })).toThrowError(ConfigError)
    expect(() => resolveEnvVars({ ai: { apiKey: '$MISSING_VAR' } })).toThrowError(
      'Invalid lexaflow config:\n  - ai.apiKey: environment variable "MISSING_VAR" is not set',
    )
  })

  it('resolves env vars in nested objects', () => {
    process.env.DB_HOST = 'localhost'
    process.env.DB_PORT = '5432'

    const result = resolveEnvVars({
      database: {
        host: '$DB_HOST',
        port: '$DB_PORT',
      },
      name: 'mydb',
    })

    expect(result).toEqual({
      database: {
        host: 'localhost',
        port: '5432',
      },
      name: 'mydb',
    })
  })

  it('resolves env vars in arrays', () => {
    process.env.LOCALE1 = 'de'
    process.env.LOCALE2 = 'fr'

    const result = resolveEnvVars(['$LOCALE1', '$LOCALE2', 'en'])
    expect(result).toEqual(['de', 'fr', 'en'])
  })

  it('passes through non-string primitives', () => {
    expect(resolveEnvVars(42)).toBe(42)
    expect(resolveEnvVars(true)).toBe(true)
    expect(resolveEnvVars(null)).toBe(null)
    expect(resolveEnvVars(undefined)).toBe(undefined)
  })

  it('does not resolve single $ character', () => {
    expect(resolveEnvVars('$')).toBe('$')
  })

  it('only resolves valid environment identifiers', () => {
    expect(resolveEnvVars('$5 off')).toBe('$5 off')
    expect(resolveEnvVars('$Use formal tone')).toBe('$Use formal tone')
    expect(resolveEnvVars('$INVALID-NAME')).toBe('$INVALID-NAME')
  })

  it('unescapes a leading double dollar', () => {
    process.env.foo = 'secret'
    expect(resolveEnvVars('$$foo')).toBe('$foo')
    expect(resolveEnvVars('$$$foo')).toBe('$$foo')
  })

  it('includes array indexes in missing variable paths', () => {
    delete process.env.MISSING_VAR
    expect(() => resolveEnvVars({ instructions: ['$MISSING_VAR'] })).toThrowError(
      /instructions\.0: environment variable "MISSING_VAR" is not set/,
    )
  })

  it('preserves class-based custom adapters', () => {
    class ClassAdapter {
      readonly name = 'class-adapter'
      translateBatch() { return Promise.resolve({ translations: [] }) }
      checkStatus() { return Promise.resolve({ available: true }) }
      validateConfig() {}
    }

    const adapter = new ClassAdapter()
    const result = resolveEnvVars({ adapter })
    expect(result.adapter).toBe(adapter)
    expect(result.adapter.translateBatch).toBeTypeOf('function')
  })
})
