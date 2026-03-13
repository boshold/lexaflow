import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { resolveEnvVars } from '../../../src/utils/env.js'

describe('resolveEnvVars', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
  })

  afterEach(() => {
    process.env = originalEnv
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
    expect(() => resolveEnvVars('$MISSING_VAR')).toThrowError(
      /Environment variable "MISSING_VAR" is not set/,
    )
    expect(() => resolveEnvVars('$MISSING_VAR')).toThrowError(
      /Referenced as "\$MISSING_VAR" in config/,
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
})
