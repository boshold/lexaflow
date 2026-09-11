import type { ValidationResult } from './validation.js'
import type { AdapterEstimate, AdapterUsage } from './adapter.js'

export interface LexaflowEngine {
  translate(options?: TranslateOptions): Promise<TranslateResult>
  validate(): Promise<ValidationResult>
  status(): Promise<StatusResult>
  watch(options?: TranslateOptions): Promise<void>
  stopWatch(): void
}

export interface TranslateOptions {
  dry?: boolean
  ci?: boolean
  force?: boolean
  locales?: string[]
  keys?: string
  prune?: boolean
  maxCost?: number
}

export interface TranslateResult {
  translated: number
  pending: number
  skipped: number
  failed: number
  errors: Array<{
    key: string
    locale: string
    error: string
    pluralForm?: string
    contextVariant?: string
  }>
  duration: number
  usage?: { perLocale: Record<string, AdapterUsage>; total: AdapterUsage }
  estimate?: { perLocale: Record<string, AdapterEstimate>; total: AdapterEstimate }
  stopped?: { reason: 'quota' | 'budget'; message: string; pending: number }
}

export interface StatusResult {
  locales: Array<LocaleStatus>
  totalKeys: number
}

export interface LocaleStatus {
  locale: string
  translated: number
  missing: number
  outdated: number
  drifted: number
  coverage: number
}
