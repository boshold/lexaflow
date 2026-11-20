import { abortableDelay, createExecutionControl, isExecutionStopped, type ExecutionControlOptions } from '../core/execution-control.js'

export interface RetryOptions extends ExecutionControlOptions {
  retries: number
  shouldRetry: (error: unknown, attempt: number) => boolean
  waitFor: (error: unknown, attempt: number) => number | undefined
  maxWaitFor?: (error: unknown, attempt: number) => number | undefined
  onRetry?: (error: unknown, attempt: number, waitMs: number) => void | Promise<void>
  /** Source of the backoff jitter in [0, 1); tests pass a fixed value */
  random?: () => number
}

/** Share of the exponential backoff added as random jitter */
export const RETRY_JITTER = 0.25

/** Transient socket and DNS failures, by `code` */
const NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
])

/** Failures before the request reached the server: nothing can have been billed */
const UNSENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])

/** Network error code of an error or of its `cause` chain */
export function networkErrorCode(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const code = 'code' in current ? current.code : undefined
    if (typeof code === 'string' && NETWORK_CODES.has(code)) return code
    current = 'cause' in current ? current.cause : undefined
  }
  return undefined
}

export function isNetworkError(error: unknown): boolean {
  return networkErrorCode(error) !== undefined
}

export function isUnsentNetworkError(error: unknown): boolean {
  const code = networkErrorCode(error)
  return code !== undefined && UNSENT_CODES.has(code)
}

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const control = createExecutionControl(options)
  const random = options.random ?? Math.random
  let attempt = 0
  try {
    while (true) {
      control.throwIfStopped()
      try {
        return await control.wait(fn())
      } catch (error) {
        if (isExecutionStopped(error)) throw error
        control.throwIfStopped()
        if (attempt >= options.retries || !options.shouldRetry(error, attempt + 1)) throw error

        attempt++
        const base = 2_000 * 2 ** (attempt - 1)
        const exponentialWait = Math.round(base * (1 + RETRY_JITTER * random()))
        const uncappedWait = Math.max(exponentialWait, options.waitFor(error, attempt) ?? 0)
        const waitMs = Math.min(uncappedWait, options.maxWaitFor?.(error, attempt) ?? Number.POSITIVE_INFINITY)
        await control.wait(Promise.resolve(options.onRetry?.(error, attempt, waitMs)))
        await abortableDelay(waitMs, control)
      }
    }
  } finally { control.dispose() }
}
