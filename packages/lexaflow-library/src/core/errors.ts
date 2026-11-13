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

  constructor(public readonly result: TranslateResult) {
    const stopped = result.stopped
    if (!stopped) throw new Error('RunStoppedError requires a stopped result')
    super(
      `CI mode: run stopped (${stopped.reason}): ${stopped.message}; ${result.translated} translated, ${result.pending} pending`,
    )
  }
}
