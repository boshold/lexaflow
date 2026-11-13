import type { ValidationResult } from './validation.js'
import type { AdapterEstimate, AdapterUsage } from './adapter.js'

export interface LexaflowEngine {
  translate(options?: TranslateOptions): Promise<TranslateResult>
  validate(): Promise<ValidationResult>
  status(): Promise<StatusResult>
  adopt(options: AdoptOptions): Promise<AdoptResult>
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
  /** With `force`: also retranslate values accepted with `adopt` */
  includeAdopted?: boolean
  /** Ignore the existing lock file and start from an empty lock */
  resetLock?: boolean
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

export interface AdoptOptions {
  locales: string[]
  dry?: boolean
  /** Ignore the existing lock file and start from an empty lock */
  resetLock?: boolean
}

export interface AdoptLocaleResult {
  locale: string
  /** Output values written to the lock as the new baseline */
  adopted: number
  /** Adopted values that replace a recorded translation (hand edits); kept by `translate --force` */
  handEdited: number
  /** Output values that already match the lock */
  unchanged: number
  /** Source entries without a value in the output file */
  missing: number
}

export interface AdoptResult {
  locales: AdoptLocaleResult[]
  /** Target hashes of other locales removed because the source changed */
  cleared: number
  /** Whether the lock file was written */
  written: boolean
}
