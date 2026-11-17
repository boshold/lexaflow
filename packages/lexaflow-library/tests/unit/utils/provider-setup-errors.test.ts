import { describe, expect, it, vi } from 'vitest'
import { observeUsageError } from '../../../src/adapters/ai/usage.js'
import { ConfigError, ProviderSetupError, providerSetupDiagnostic } from '../../../src/core/errors.js'
import { getErrorUsage, withUsage } from '../../../src/core/usage.js'

const setupKey = Symbol.for('@bosdev/lexaflow/provider-setup-error')
const secret = 'untrusted-provider-secret'
const usage = { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, paidEquivalentUsd: 0, model: 'fixture' }

function transported(error: Error): Error {
  return Object.defineProperties(new Error(secret), Object.getOwnPropertyDescriptors(error))
}

describe('portable provider setup errors', () => {
  it.each(['AI_SDK_MISSING', 'AI_CLI_MISSING', 'AI_NOT_LOGGED_IN'] as const)('retains immutable %s through unrelated constructors and usage clones', code => {
    const original = new ProviderSetupError(code)
    const descriptor = Object.getOwnPropertyDescriptor(original, setupKey)
    expect(descriptor).toMatchObject({ enumerable: false, configurable: false, writable: false })
    expect(Object.isFrozen(descriptor?.value)).toBe(true)
    const error = transported(original)
    expect(error).not.toBeInstanceOf(ProviderSetupError)
    error.message = secret
    const clones = [error, withUsage(error, usage), observeUsageError(error, [{ inputTokens: 0, outputTokens: 0 }])]
    for (const clone of clones) {
      expect(Object.getOwnPropertyDescriptor(clone, setupKey)).toEqual(descriptor)
      const diagnostic = providerSetupDiagnostic(clone, 'de')
      expect(diagnostic).toMatchObject({ code, locale: 'de', severity: 'error' })
      expect(JSON.stringify(diagnostic)).not.toContain(secret)
      expect(Object.keys(clone)).not.toContain(String(setupKey))
    }
    expect(getErrorUsage(clones[1])).toEqual(usage)
    expect(getErrorUsage(error)).toBeUndefined()
    expect(original).toBeInstanceOf(ConfigError)
    expect(original.message).not.toContain(secret)
  })

  it.each([
    Object.freeze({ version: 2, code: 'AI_SDK_MISSING' }),
    Object.freeze({ version: 1, code: 'AI_UNKNOWN' }),
    Object.freeze({ version: 1, code: 'AI_SDK_MISSING', message: secret }),
    { version: 1, code: 'AI_SDK_MISSING' },
    'AI_SDK_MISSING', null,
  ])('rejects unsupported, malformed and mutable markers: %j', marker => {
    const error = new Error(secret)
    Object.defineProperty(error, setupKey, { value: marker })
    expect(providerSetupDiagnostic(error, 'de')).toBeUndefined()
  })

  it('rejects inherited, writable, enumerable and configurable markers', () => {
    const marker = Object.freeze({ version: 1, code: 'AI_SDK_MISSING' })
    const parent = Object.defineProperty(new Error(secret), setupKey, { value: marker })
    const inherited: Error = Object.create(parent)
    expect(providerSetupDiagnostic(inherited, 'de')).toBeUndefined()
    for (const flag of ['writable', 'enumerable', 'configurable']) {
      const error = new Error(secret)
      Object.defineProperty(error, setupKey, { value: marker, [flag]: true })
      expect(providerSetupDiagnostic(error, 'de')).toBeUndefined()
    }
  })

  it('does not evaluate hostile marker, payload or raw message getters', () => {
    const read = vi.fn(() => { throw new Error(secret) })
    const markerGetter = Object.defineProperty(new Error(), setupKey, { get: read })
    const payload = Object.freeze(Object.defineProperties({}, { version: { value: 1 }, code: { get: read } }))
    const payloadGetter = Object.defineProperty(new Error(), setupKey, { value: payload })
    const valid = transported(new ProviderSetupError('AI_SDK_MISSING'))
    Object.defineProperty(valid, 'message', { get: read })
    expect(providerSetupDiagnostic(markerGetter, 'de')).toBeUndefined()
    expect(providerSetupDiagnostic(payloadGetter, 'de')).toBeUndefined()
    expect(providerSetupDiagnostic(valid, 'de')?.code).toBe('AI_SDK_MISSING')
    expect(read).not.toHaveBeenCalled()
    expect(providerSetupDiagnostic(new Proxy({}, { getOwnPropertyDescriptor: read }), 'de')).toBeUndefined()
  })

  it('does not classify plain and ConfigError prefix spoofs', () => {
    for (const error of [new Error(`AI_SDK_MISSING: ${secret}`), new ConfigError(`AI_SDK_MISSING: ${secret}`), null, 'AI_SDK_MISSING']) {
      expect(providerSetupDiagnostic(error, 'de')).toBeUndefined()
    }
  })
})
