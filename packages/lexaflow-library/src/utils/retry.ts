import { abortableDelay, createExecutionControl, isExecutionStopped, type ExecutionControlOptions } from '../core/execution-control.js'

export interface RetryOptions extends ExecutionControlOptions {
  retries: number
  shouldRetry: (error: unknown, attempt: number) => boolean
  waitFor: (error: unknown, attempt: number) => number | undefined
  maxWaitFor?: (error: unknown, attempt: number) => number | undefined
  onRetry?: (error: unknown, attempt: number, waitMs: number) => void | Promise<void>
}

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const control = createExecutionControl(options)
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
        const exponentialWait = 2_000 * 2 ** (attempt - 1)
        const uncappedWait = Math.max(exponentialWait, options.waitFor(error, attempt) ?? 0)
        const waitMs = Math.min(uncappedWait, options.maxWaitFor?.(error, attempt) ?? Number.POSITIVE_INFINITY)
        await control.wait(Promise.resolve(options.onRetry?.(error, attempt, waitMs)))
        await abortableDelay(waitMs, control)
      }
    }
  } finally { control.dispose() }
}
