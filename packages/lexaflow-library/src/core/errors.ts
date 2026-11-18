import { z } from 'zod'
import type { TranslateResult } from '../types/engine.js'
import type { GroupDiagnostic } from '../types/group-engine.js'

export class ConfigError extends Error {
  override readonly name = 'ConfigError'
}

const PROVIDER_SETUP_MESSAGES = {
  AI_SDK_MISSING: 'AI_SDK_MISSING: Install the optional SDK for the selected subscription provider.',
  AI_CLI_MISSING: 'AI_CLI_MISSING: Install the native CLI for the selected subscription provider.',
  AI_NOT_LOGGED_IN: 'AI_NOT_LOGGED_IN: Sign in to the selected subscription provider.',
}
const providerSetupKey = Symbol.for('@bosdev/lexaflow/provider-setup-error')
const ProviderSetupMarkerSchema = z.strictObject({
  version: z.literal(1),
  code: z.enum(['AI_SDK_MISSING', 'AI_CLI_MISSING', 'AI_NOT_LOGGED_IN']),
})

export class ProviderSetupError extends ConfigError {
  constructor(readonly code: keyof typeof PROVIDER_SETUP_MESSAGES) {
    super(PROVIDER_SETUP_MESSAGES[code])
    Object.defineProperty(this, providerSetupKey, { value: Object.freeze({ version: 1, code }) })
  }
}

export function providerSetupDiagnostic(error: unknown, locale: string): GroupDiagnostic | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, providerSetupKey)
    if (!descriptor || !('value' in descriptor) || descriptor.enumerable || descriptor.configurable || descriptor.writable) return undefined
    const marker: unknown = descriptor.value
    if (typeof marker !== 'object' || marker === null || !Object.isFrozen(marker)) return undefined
    const keys = Reflect.ownKeys(marker)
    if (keys.length !== 2 || !keys.includes('version') || !keys.includes('code')) return undefined
    const version = Object.getOwnPropertyDescriptor(marker, 'version')
    const code = Object.getOwnPropertyDescriptor(marker, 'code')
    if (!version || !code || !('value' in version) || !('value' in code)) return undefined
    const versionValue: unknown = version.value
    const codeValue: unknown = code.value
    const parsed = ProviderSetupMarkerSchema.safeParse({ version: versionValue, code: codeValue })
    if (!parsed.success) return undefined
    return { code: parsed.data.code, message: PROVIDER_SETUP_MESSAGES[parsed.data.code], locale, severity: 'error' }
  } catch { return undefined }
}

/** Wrong command usage, such as a missing or invalid option value */
export class UsageError extends Error {
  override readonly name = 'UsageError'
}

/** An existing lock file that cannot be read, parsed or validated */
export class LockFileError extends Error {
  override readonly name = 'LockFileError'
}

export class RunStoppedError extends Error {
  override readonly name = 'RunStoppedError'

  constructor(public readonly result: TranslateResult, message?: string) {
    const stopped = result.stopped
    if (!stopped && message === undefined) throw new Error('RunStoppedError requires a stopped result')
    super(message ?? (stopped === undefined ? '' : `CI mode: run stopped (${stopped.reason}): ${stopped.message}; ${result.translated} translated, ${result.pending} pending`))
  }
}
