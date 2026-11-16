export type GroupLockErrorCode = 'LOCK_INVALID_JSON' | 'LOCK_UNSUPPORTED_VERSION' | 'LOCK_INVALID_SCHEMA'

export class GroupLockError extends Error {
  constructor(
    readonly code: GroupLockErrorCode,
    readonly path: string,
    message: string,
    readonly locations: readonly (readonly PropertyKey[])[] = [],
    options?: ErrorOptions,
  ) {
    super(`${path}: ${message}`, options)
    this.name = 'GroupLockError'
  }
}
