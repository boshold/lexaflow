import type { TranslateResult } from '../types/engine.js'

export class ConfigError extends Error {
  override readonly name = 'ConfigError'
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
