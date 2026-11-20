export type QuotaKind = 'daily' | 'rate-limit' | 'rpd'

export class QuotaExhaustedError extends Error {
  constructor(
    message: string,
    readonly kind: QuotaKind,
  ) {
    super(message)
    this.name = 'QuotaExhaustedError'
  }
}

export class BudgetExhaustedError extends Error {
  readonly reason = 'budget' as const

  constructor(message: string) {
    super(message)
    this.name = 'BudgetExhaustedError'
  }
}

/** An AI request got no answer within `ai.requestTimeoutMs`; it is retried like a transient failure */
export class RequestTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`request timed out after ${Math.round(timeoutMs / 1_000)}s`)
    this.name = 'RequestTimeoutError'
  }
}
