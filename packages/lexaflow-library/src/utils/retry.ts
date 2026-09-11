export interface RetryOptions {
  retries: number
  shouldRetry: (error: unknown, attempt: number) => boolean
  waitFor: (error: unknown, attempt: number) => number | undefined
  onRetry?: (error: unknown, attempt: number, waitMs: number) => void | Promise<void>
}

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  let attempt = 0

  while (true) {
    try {
      return await fn()
    } catch (error) {
      if (attempt >= options.retries || !options.shouldRetry(error, attempt + 1)) throw error

      attempt++
      const exponentialWait = 2_000 * 2 ** (attempt - 1)
      const waitMs = Math.max(exponentialWait, options.waitFor(error, attempt) ?? 0)
      await options.onRetry?.(error, attempt, waitMs)
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
    }
  }
}
