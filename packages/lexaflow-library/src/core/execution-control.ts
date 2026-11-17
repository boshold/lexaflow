import { UsageError } from './errors.js'
import type { ReviewRunResult, TranslateResult } from '../types/engine.js'

export interface ExecutionControlOptions {
  signal?: AbortSignal
  deadlineAt?: number
  shutdownTimeoutMs?: number
}

export interface ExecutionControl extends ExecutionControlOptions {
  signal: AbortSignal
  shutdownTimeoutMs: number
  throwIfStopped(): void
  wait<T>(promise: Promise<T>): Promise<T>
  dispose(): void
}

export class ExecutionStoppedError extends Error {
  override readonly name = 'ExecutionStoppedError'
  readonly stoppedAt = Date.now()

  constructor(readonly code: 'CANCELLED' | 'DEADLINE_EXCEEDED') {
    super(code === 'CANCELLED' ? 'Execution cancelled' : 'Execution deadline exceeded')
  }
}

export class ExecutionCleanupError extends Error {
  override readonly name = 'ExecutionCleanupError'
  readonly code = 'CLEANUP_TIMEOUT'

  constructor(readonly result?: TranslateResult | ReviewRunResult) { super('Execution cleanup timed out') }
}

const shutdownDeadlines = new WeakMap<ExecutionControlOptions, number>()

interface CleanupScope {
  pending: Set<Promise<void>>
  parent?: CleanupScope
}

const cleanupScopes = new WeakMap<AbortSignal, CleanupScope>()

export function trackExecutionCleanup<T>(promise: Promise<T>, options: ExecutionControlOptions): Promise<T> {
  const scopes: CleanupScope[] = []
  let scope = options.signal === undefined ? undefined : cleanupScopes.get(options.signal)
  const settled = promise.then(() => {}, () => {})
  while (scope !== undefined) {
    scopes.push(scope)
    scope.pending.add(settled)
    scope = scope.parent
  }
  void settled.then(() => { for (const entry of scopes) entry.pending.delete(settled) })
  return promise
}

export async function drainExecutionCleanup(options: ExecutionControlOptions): Promise<void> {
  const scope = options.signal === undefined ? undefined : cleanupScopes.get(options.signal)
  if (scope === undefined || scope.pending.size === 0) return
  const deadlineAt = executionShutdownDeadline(options)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.all([...scope.pending]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ExecutionCleanupError()), Math.max(0, deadlineAt - Date.now()))
      }),
    ])
  } finally { if (timer !== undefined) clearTimeout(timer) }
}

export function executionShutdownDeadline(options: ExecutionControlOptions = {}): number {
  const reason: unknown = options.signal?.reason
  const started = options.signal?.aborted && isExecutionStopped(reason) ? reason.stoppedAt : Date.now()
  const stoppedDeadline = started + (options.shutdownTimeoutMs ?? 10_000)
  const deadline = Math.min(shutdownDeadlines.get(options) ?? Number.POSITIVE_INFINITY, stoppedDeadline)
  shutdownDeadlines.set(options, deadline)
  return deadline
}

export function resumeExecutionAfterCleanup(options: ExecutionControlOptions): void {
  throwIfExecutionStopped(options)
  shutdownDeadlines.delete(options)
}

export function isExecutionStopped(error: unknown): error is ExecutionStoppedError {
  return error instanceof ExecutionStoppedError
}

export function throwIfExecutionStopped(options: ExecutionControlOptions = {}): void {
  if (options.signal?.aborted) {
    if (isExecutionStopped(options.signal.reason)) throw options.signal.reason
    throw new ExecutionStoppedError('CANCELLED')
  }
  if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) throw new ExecutionStoppedError('DEADLINE_EXCEEDED')
}

export function createExecutionControl(options: ExecutionControlOptions = {}): ExecutionControl {
  const { signal, deadlineAt, shutdownTimeoutMs: requestedShutdownTimeoutMs } = options
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new UsageError('signal must be an AbortSignal')
  if (deadlineAt !== undefined && !Number.isFinite(deadlineAt)) throw new UsageError('deadlineAt must be finite')
  const shutdownTimeoutMs = requestedShutdownTimeoutMs ?? 10_000
  if (!Number.isSafeInteger(shutdownTimeoutMs) || shutdownTimeoutMs <= 0) throw new UsageError('shutdownTimeoutMs must be a positive integer')
  const controller = new AbortController()
  const parent = signal === undefined ? undefined : cleanupScopes.get(signal)
  cleanupScopes.set(controller.signal, { pending: new Set(), ...(parent === undefined ? {} : { parent }) })
  const onAbort = () => {
    const reason: unknown = signal?.reason
    controller.abort(isExecutionStopped(reason) ? reason : new ExecutionStoppedError('CANCELLED'))
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  const scheduleDeadline = () => {
    if (disposed || controller.signal.aborted || deadlineAt === undefined) return
    const remaining = deadlineAt - Date.now()
    if (remaining <= 0) controller.abort(new ExecutionStoppedError('DEADLINE_EXCEEDED'))
    else timer = setTimeout(scheduleDeadline, Math.min(remaining, 2_147_483_647))
  }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  scheduleDeadline()
  const control: ExecutionControl = {
    signal: controller.signal,
    ...(deadlineAt === undefined ? {} : { deadlineAt }),
    shutdownTimeoutMs,
    throwIfStopped() { throwIfExecutionStopped(control) },
    async wait<T>(promise: Promise<T>): Promise<T> {
      let onStop: (() => void) | undefined
      const stopped = new Promise<never>((_, reject) => {
        onStop = () => {
          try { control.throwIfStopped() } catch (error) { reject(error) }
        }
        if (controller.signal.aborted) onStop()
        else controller.signal.addEventListener('abort', onStop, { once: true })
      })
      try { return await Promise.race([promise, stopped]) }
      finally { if (onStop !== undefined) controller.signal.removeEventListener('abort', onStop) }
    },
    dispose() {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
  }
  return control
}

export async function waitForExecution<T>(promise: Promise<T>, options: ExecutionControlOptions = {}): Promise<T> {
  const control = createExecutionControl(options)
  try { return await control.wait(promise) }
  finally { control.dispose() }
}

export async function abortableDelay(ms: number, options: ExecutionControlOptions = {}): Promise<void> {
  throwIfExecutionStopped(options)
  let timer: ReturnType<typeof setTimeout> | undefined
  try { await waitForExecution(new Promise<void>(resolve => { timer = setTimeout(resolve, ms) }), options) }
  finally { if (timer !== undefined) clearTimeout(timer) }
}
