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
