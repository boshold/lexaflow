export const QA_CHECKS = [
  'placeholders',
  'literal',
  'pipe-plurals',
  'max-length',
  'empty',
  'glossary',
  'unchanged',
  'length',
  'capitalization',
  'encoding',
  'leftover',
] as const

export type QaCheck = typeof QA_CHECKS[number]
/** `info` findings are shown but never fail a run */
export type QaSeverity = 'error' | 'warning' | 'info'

export interface QaConfig {
  /** Allowed target/source length ratio; default 0.3 to 3, for sources of 10 or more characters */
  lengthRatio?: { min: number; max: number }
  /** Source values that may stay unchanged (brand names, codes) */
  unchangedAllowlist?: string[]
  /** `leftover` check: shortest source word (default 5 letters) and words never reported */
  leftover?: { minLength?: number; ignore?: string[] }
  /** Severity per check; `off` disables it */
  severity?: Partial<Record<QaCheck, QaSeverity | 'off'>>
}

export interface QaFinding {
  locale: string
  namespace: string
  key: string
  /** `entryId`: namespace::key with plural form and variant */
  id: string
  pluralForm?: string
  contextVariant?: string
  check: QaCheck
  severity: QaSeverity
  message: string
  source: string
  target: string
}

export interface QaOptions {
  /** Target locales; default all */
  locales?: string[]
  /** Key glob */
  keys?: string
}

export interface QaResult {
  findings: QaFinding[]
  /** Values compared per locale */
  checked: Record<string, number>
  /** Source entries without an output value per locale */
  missing: Record<string, number>
  errors: number
  warnings: number
  infos: number
}
