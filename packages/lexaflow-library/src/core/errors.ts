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

export class ProviderSetupError extends ConfigError {
  constructor(readonly code: keyof typeof PROVIDER_SETUP_MESSAGES) {
    super(PROVIDER_SETUP_MESSAGES[code])
  }
}

export function providerSetupDiagnostic(error: unknown, locale: string): GroupDiagnostic | undefined {
  if (!(error instanceof ProviderSetupError)) return undefined
  switch (error.code) {
    case 'AI_SDK_MISSING':
    case 'AI_CLI_MISSING':
    case 'AI_NOT_LOGGED_IN':
      return { code: error.code, message: PROVIDER_SETUP_MESSAGES[error.code], locale, severity: 'error' }
  }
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
