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
