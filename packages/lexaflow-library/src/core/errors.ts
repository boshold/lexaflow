import type { TranslateResult } from '../types/engine.js'

export class ConfigError extends Error {
  override readonly name = 'ConfigError'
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
