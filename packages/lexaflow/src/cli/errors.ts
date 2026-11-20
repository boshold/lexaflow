import { CommanderError } from 'commander'
import { z } from 'zod'
import { EXIT_CODES } from './exit-codes.js'

export interface ReportedError {
  name: 'GroupCommandError'
  code: string
  message: string
  exitCode: number
  file?: string
  key?: string
  locale?: string
  line?: number
  column?: number
  /** Cause chain and stacks; only with --verbose */
  details?: string[]
}

const MAX_MESSAGE = 4000
const CODE = /^[A-Z][A-Z0-9_]{0,127}$/
const CODE_PREFIX = /^([A-Z][A-Z0-9_]{2,63}): /

export function commandError(code: string, message: string, exitCode: number = EXIT_CODES.USAGE): ReportedError {
  return { name: 'GroupCommandError', code, message, exitCode }
}

const ReportedErrorSchema = z.object({
  name: z.literal('GroupCommandError'),
  code: z.string().regex(CODE),
  message: z.string().min(1),
  exitCode: z.number().int().min(1).max(255),
  file: z.string().optional(),
  key: z.string().optional(),
  locale: z.string().optional(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
})

const ErrorFieldsSchema = z.object({
  name: z.string(), message: z.string().optional(), code: z.string().optional(),
  file: z.string().optional(), path: z.string().optional(), key: z.string().optional(), locale: z.string().optional(),
  line: z.number().int().positive().optional(), column: z.number().int().positive().optional(),
  paths: z.array(z.string().trim().min(1)).min(1).optional(), resources: z.array(z.string().trim().min(1)).min(1).optional(),
}).superRefine((error, context) => {
  if ((error.name === 'InspectionSnapshotError' || error.name === 'RecoveryConflictError') && error.paths === undefined) {
    context.addIssue({ code: 'custom', path: ['paths'], message: 'Affected paths are required' })
  }
  if (error.name === 'WriteResourceError' && error.resources === undefined) {
    context.addIssue({ code: 'custom', path: ['resources'], message: 'Affected resources are required' })
  }
})

const DOMAIN_NAMES = new Set(['BatchStateError', 'GroupLockError', 'InspectionSnapshotError', 'TransactionError', 'RecoveryConflictError', 'WriteResourceError', 'OutputSnapshotError', 'SourceCatalogError'])
const { FAILED, USAGE, SIGINT } = EXIT_CODES
const DOMAIN_CODES: Record<string, { code: string; message: string; exitCode: number }> = {
  CANCELLED: { code: 'CANCELLED', message: 'Command cancelled.', exitCode: SIGINT },
  DEADLINE_EXCEEDED: { code: 'DEADLINE_EXCEEDED', message: 'Command deadline exceeded.', exitCode: FAILED },
  LOCK_UNSUPPORTED_VERSION: { code: 'LOCK_VERSION_UNSUPPORTED', message: 'Lock version is unsupported; snapshot output and explicitly rebuild/adopt the lock.', exitCode: USAGE },
  LOCK_INVALID_JSON: { code: 'LOCK_INVALID', message: 'Lock data is invalid.', exitCode: USAGE },
  LOCK_INVALID_SCHEMA: { code: 'LOCK_INVALID', message: 'Lock data is invalid.', exitCode: USAGE },
  RECOVERY_REQUIRED: { code: 'RECOVERY_REQUIRED', message: 'An interrupted transaction requires recovery before inspection.', exitCode: FAILED },
  RECOVERY_CONFLICT: { code: 'RECOVERY_CONFLICT', message: 'Transaction recovery conflicts with current files; preserve the recovery evidence.', exitCode: FAILED },
  CONCURRENT_MODIFICATION: { code: 'CONCURRENT_MODIFICATION', message: 'Files changed during inspection; retry the command.', exitCode: FAILED },
  LOCK_CONTENDED: { code: 'LOCK_CONTENDED', message: 'Another writer holds a required resource.', exitCode: FAILED },
  SOURCE_CHANGED: { code: 'SOURCE_CHANGED', message: 'Source changed before commit; retry the command.', exitCode: FAILED },
  OUTPUT_CHANGED: { code: 'OUTPUT_CHANGED', message: 'Output changed before commit; edits were preserved.', exitCode: FAILED },
  LOCK_CHANGED: { code: 'CONCURRENT_MODIFICATION', message: 'Lock changed before commit; retry the command.', exitCode: FAILED },
  TRANSACTION_BUSY: { code: 'LOCK_CONTENDED', message: 'An overlapping transaction is active.', exitCode: FAILED },
  TRANSACTION_INVALID: { code: 'WRITE_FAILED', message: 'Transaction could not be committed safely.', exitCode: FAILED },
  OUTPUT_INVALID: { code: 'OUTPUT_INVALID', message: 'Existing output cannot be read or validated safely.', exitCode: USAGE },
  SOURCE_INVALID: { code: 'SOURCE_INVALID', message: 'Translation source is invalid.', exitCode: USAGE },
  SOURCE_COLLISION: { code: 'SOURCE_INVALID', message: 'Translation source has conflicting identities.', exitCode: USAGE },
  BATCH_OPEN: { code: 'BATCH_OPEN', message: 'A submitted Message Batch is recorded; rerun with --batch to resume it, or --batch-discard to drop it.', exitCode: USAGE },
  BATCH_STATE_INVALID: { code: 'BATCH_STATE_INVALID', message: 'The batch state file cannot be read; check it, or remove it after cancelling the batch.', exitCode: USAGE },
  BATCH_STATE_MISMATCH: { code: 'BATCH_STATE_MISMATCH', message: 'The recorded batch was submitted with another model or endpoint; rerun with that setup or use --batch-discard.', exitCode: USAGE },
  BATCH_ADOPT_AMBIGUOUS: { code: 'BATCH_ADOPT_AMBIGUOUS', message: 'The submitted batch could not be identified; rerun with --batch-adopt <id>, or drop it with --batch-discard-pending.', exitCode: USAGE },
  BATCH_RESULTS_EXPIRED: { code: 'BATCH_RESULTS_EXPIRED', message: 'The recorded batch results expired (kept 29 days); the earlier batch was billed. Rerun with --batch-discard, then --batch to submit again.', exitCode: USAGE },
  BATCH_UNSUPPORTED: { code: 'BATCH_UNSUPPORTED', message: 'Message Batches need ai.provider anthropic and a run without --dry for cancel or discard.', exitCode: USAGE },
}

/** Library errors whose messages are built from field paths, option and variable names, never from values. */
const USER_ERRORS: Record<string, { code: string; exitCode: number }> = {
  ConfigError: { code: 'CONFIG_INVALID', exitCode: USAGE },
  UsageError: { code: 'INVALID_OPTIONS', exitCode: USAGE },
  LockFileError: { code: 'LOCK_INVALID', exitCode: USAGE },
}

function truncate(message: string): string {
  return message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}…` : message
}

function withLocation(error: ReportedError, fields: { file?: string; key?: string; locale?: string; line?: number; column?: number }): ReportedError {
  return {
    ...error,
    ...(fields.file === undefined ? {} : { file: fields.file }),
    ...(fields.key === undefined ? {} : { key: fields.key }),
    ...(fields.locale === undefined ? {} : { locale: fields.locale }),
    ...(fields.line === undefined ? {} : { line: fields.line }),
    ...(fields.column === undefined ? {} : { column: fields.column }),
  }
}

function causeChain(error: unknown): string[] {
  const lines: string[] = []
  const seen = new Set<unknown>()
  for (let current: unknown = error; current !== undefined && current !== null && !seen.has(current) && lines.length < 10;) {
    seen.add(current)
    lines.push(current instanceof Error ? current.stack ?? `${current.name}: ${current.message}` : String(current))
    current = current instanceof Error ? current.cause : undefined
  }
  return lines.map((line, index) => index === 0 ? line : `Caused by: ${line}`)
}

/** The error as printed: code, message, location and exit code. Messages of unknown errors are never shown without `verbose`. */
export function toReportedError(error: unknown, options: { verbose?: boolean } = {}): ReportedError {
  const reported = ReportedErrorSchema.safeParse(error)
  if (reported.success) {
    // 3 is reserved for --check; an error that carries it (an older library) is a plain failure.
    const exitCode = reported.data.exitCode === EXIT_CODES.CHECK_UNRESOLVED ? FAILED : reported.data.exitCode
    return { ...reported.data, message: truncate(reported.data.message), exitCode }
  }
  if (error instanceof CommanderError) {
    return commandError('INVALID_OPTIONS', error.message.replace(/^error:\s*/, '').trim() || 'Invalid command arguments.')
  }
  const fields = ErrorFieldsSchema.safeParse(error)
  if (fields.success) {
    const { name, code, message = '' } = fields.data
    const location = { ...fields.data, file: fields.data.file ?? fields.data.path ?? fields.data.paths?.[0] ?? fields.data.resources?.[0] }
    const user = Object.hasOwn(USER_ERRORS, name) ? USER_ERRORS[name] : undefined
    if (user !== undefined) {
      const prefixed = CODE_PREFIX.exec(message)?.[1]
      const resolvedCode = code !== undefined && CODE.test(code) ? code : prefixed ?? user.code
      return withLocation(commandError(resolvedCode, truncate(message.trim() || resolvedCode), user.exitCode), location)
    }
    if (name === 'ExecutionCleanupError') return commandError('CLEANUP_TIMEOUT', 'Execution cleanup timed out.', FAILED)
    if (name === 'ExecutionStoppedError' && (code === 'CANCELLED' || code === 'DEADLINE_EXCEEDED')) return { name: 'GroupCommandError', ...DOMAIN_CODES[code]! }
    if (DOMAIN_NAMES.has(name) && code !== undefined && Object.hasOwn(DOMAIN_CODES, code)) {
      return withLocation({ name: 'GroupCommandError', ...DOMAIN_CODES[code]! }, location)
    }
  }
  const name = error instanceof Error ? error.name : typeof error
  return {
    ...commandError('INTERNAL_ERROR', options.verbose ? `Internal error (${name}).` : `Internal error (${name}). Rerun with --verbose for details.`, FAILED),
    ...(options.verbose ? { details: causeChain(error) } : {}),
  }
}
