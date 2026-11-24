import { z } from 'zod'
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

const STOP_MESSAGES = { CANCELLED: 'Execution cancelled', DEADLINE_EXCEEDED: 'Execution deadline exceeded' }
const stoppedErrorKey = Symbol.for('@bosdev/lexaflow/execution-stopped-error')
const StoppedErrorMarkerSchema = z.strictObject({
  version: z.literal(1),
  code: z.enum(['CANCELLED', 'DEADLINE_EXCEEDED']),
  stoppedAt: z.number().finite(),
})

export class ExecutionStoppedError extends Error {
  override readonly name = 'ExecutionStoppedError'
  readonly stoppedAt = Date.now()

  constructor(readonly code: 'CANCELLED' | 'DEADLINE_EXCEEDED') {
    super(STOP_MESSAGES[code])
    Object.defineProperty(this, stoppedErrorKey, { value: Object.freeze({ version: 1, code, stoppedAt: this.stoppedAt }) })
  }
}

export class ExecutionCleanupError extends Error {
  override readonly name = 'ExecutionCleanupError'
  readonly code = 'CLEANUP_TIMEOUT'

  constructor(readonly result?: TranslateResult | ReviewRunResult) { super('Execution cleanup timed out') }
}

interface CleanupScope {
  cleanupFailed?: boolean
  pending: Set<Promise<void>>
  shutdownTimeoutMs: number
  parent?: CleanupScope
}

interface ExecutionRegistry {
  version: 1
  shutdownDeadlines: WeakMap<ExecutionControlOptions, number>
  cleanupScopes: WeakMap<AbortSignal, CleanupScope>
}

function ownValue(value: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor && 'value' in descriptor ? descriptor.value : undefined
}

function isExecutionRegistry(value: unknown): value is ExecutionRegistry {
  try {
    return typeof value === 'object' && value !== null && Object.isFrozen(value)
      && Reflect.ownKeys(value).length === 3 && ownValue(value, 'version') === 1
      && ownValue(value, 'shutdownDeadlines') instanceof WeakMap && ownValue(value, 'cleanupScopes') instanceof WeakMap
  } catch { return false }
}

function executionRegistry(): ExecutionRegistry {
  const key = Symbol.for('@bosdev/lexaflow/execution-control/v1')
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
  if (descriptor !== undefined) {
    const value: unknown = 'value' in descriptor ? descriptor.value : undefined
    if (descriptor.enumerable || descriptor.configurable || descriptor.writable || !isExecutionRegistry(value)) {
      throw new UsageError('Incompatible execution control registry')
    }
    return value
  }
  const value: ExecutionRegistry = Object.freeze({
    version: 1,
    shutdownDeadlines: new WeakMap<ExecutionControlOptions, number>(),
    cleanupScopes: new WeakMap<AbortSignal, CleanupScope>(),
  })
  Object.defineProperty(globalThis, key, { value })
  return value
}

const { shutdownDeadlines, cleanupScopes } = executionRegistry()

export function trackExecutionCleanup<T>(promise: Promise<T>, options: ExecutionControlOptions): Promise<T> {
  const scopes: CleanupScope[] = []
  let scope = options.signal === undefined ? undefined : cleanupScopes.get(options.signal)
  const settled = promise.then(() => {}, (error: unknown) => {
    if (error instanceof ExecutionCleanupError) {
      for (const entry of scopes) entry.cleanupFailed = true
    }
  })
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
  if (scope === undefined) return
  if (scope.pending.size === 0) {
    if (scope.cleanupFailed) throw new ExecutionCleanupError()
    return
  }
  const deadlineAt = executionShutdownDeadline(options)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.all(scope.pending),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ExecutionCleanupError()), Math.max(0, deadlineAt - Date.now()))
      }),
    ])
    if (scope.cleanupFailed) throw new ExecutionCleanupError()
  } finally { if (timer !== undefined) clearTimeout(timer) }
}

export function executionShutdownDeadline(options: ExecutionControlOptions = {}): number {
  const reason: unknown = options.signal?.reason
  const started = options.signal?.aborted && isExecutionStopped(reason) ? reason.stoppedAt : Date.now()
  const inheritedTimeout = options.signal === undefined ? undefined : cleanupScopes.get(options.signal)?.shutdownTimeoutMs
  const timeout = Math.min(options.shutdownTimeoutMs ?? inheritedTimeout ?? 10_000, inheritedTimeout ?? Number.POSITIVE_INFINITY)
  const stoppedDeadline = started + timeout
  const deadline = Math.min(shutdownDeadlines.get(options) ?? Number.POSITIVE_INFINITY, stoppedDeadline)
  shutdownDeadlines.set(options, deadline)
  return deadline
}

export function resumeExecutionAfterCleanup(options: ExecutionControlOptions): void {
  throwIfExecutionStopped(options)
  shutdownDeadlines.delete(options)
}

export function isExecutionStopped(error: unknown): error is ExecutionStoppedError {
  if (typeof error !== 'object' || error === null) return false
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, stoppedErrorKey)
    if (!descriptor || !('value' in descriptor) || descriptor.enumerable || descriptor.configurable || descriptor.writable) return false
    const marker: unknown = descriptor.value
    if (typeof marker !== 'object' || marker === null || !Object.isFrozen(marker) || Reflect.ownKeys(marker).length !== 3) return false
    const parsed = StoppedErrorMarkerSchema.safeParse({
      version: ownValue(marker, 'version'), code: ownValue(marker, 'code'), stoppedAt: ownValue(marker, 'stoppedAt'),
    })
    return parsed.success && ownValue(error, 'name') === 'ExecutionStoppedError'
      && ownValue(error, 'code') === parsed.data.code && ownValue(error, 'stoppedAt') === parsed.data.stoppedAt
      && ownValue(error, 'message') === STOP_MESSAGES[parsed.data.code]
  } catch { return false }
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
  const parent = signal === undefined ? undefined : cleanupScopes.get(signal)
  const requestedTimeout = requestedShutdownTimeoutMs ?? parent?.shutdownTimeoutMs ?? 10_000
  if (!Number.isSafeInteger(requestedTimeout) || requestedTimeout <= 0) throw new UsageError('shutdownTimeoutMs must be a positive integer')
  const shutdownTimeoutMs = Math.min(requestedTimeout, parent?.shutdownTimeoutMs ?? Number.POSITIVE_INFINITY)
  const controller = new AbortController()
  cleanupScopes.set(controller.signal, { pending: new Set(), shutdownTimeoutMs, ...(parent === undefined ? {} : { parent }) })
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
