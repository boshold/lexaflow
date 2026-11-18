const USER_ERROR_NAMES = new Set(['ConfigError', 'UsageError', 'LockFileError'])

/** Errors the user can fix (config, usage, lock file): print one line and exit 2, no stack trace. */
export function isUserError(error: unknown): error is Error {
  return error instanceof Error && (USER_ERROR_NAMES.has(error.name)
    || error.name === 'GroupCommandError' && Reflect.get(error, 'exitCode') === 2)
}
