/**
 * Exit codes of every lexaflow command.
 *
 * | Code    | Meaning |
 * | ------- | ------- |
 * | 0       | Success |
 * | 1       | The work failed: failed items, error diagnostics, qa findings, conflicts, a fatal stop, persistence or internal errors |
 * | 2       | Usage or configuration error: invalid options, config, source, lock or output; missing provider, key or setup |
 * | 3       | `--check` (or legacy `--ci`) found unresolved work |
 * | 4       | Stopped by quota, plan limit, budget or `--batch-timeout`; completed work is kept |
 * | 128 + n | Stopped by signal n: 129 SIGHUP, 130 SIGINT (also a cancelled prompt), 143 SIGTERM |
 */
export const EXIT_CODES = {
  OK: 0,
  FAILED: 1,
  USAGE: 2,
  CHECK_UNRESOLVED: 3,
  STOPPED: 4,
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
} as const

export type ExitCode = typeof EXIT_CODES[keyof typeof EXIT_CODES]

export const HANDLED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
export type HandledSignal = typeof HANDLED_SIGNALS[number]
