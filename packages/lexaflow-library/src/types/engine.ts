import type { QaOptions, QaResult } from './qa.js'
import type { SuggestGlossaryOptions, SuggestGlossaryResult } from '../core/glossary.js'
import type { ValidationResult } from './validation.js'
import type { AdapterEstimate, AdapterUsage, BatchSizeChange } from './adapter.js'

export interface LexaflowEngine {
  translate(options?: TranslateOptions): Promise<TranslateResult>
  validate(): Promise<ValidationResult>
  status(options?: StatusOptions): Promise<StatusResult>
  adopt(options: AdoptOptions): Promise<AdoptResult>
  /** Offline checks of the output against the source; reads files only */
  qa(options?: QaOptions): Promise<QaResult>
  /** Draft glossary entries for target locales; never writes files */
  suggestGlossary(options: SuggestGlossaryOptions): Promise<SuggestGlossaryResult>
  /** Copy entries of older lock files into this config's lock under a new namespace */
  mergeLocks(options: MergeLocksOptions): Promise<MergeLocksResult>
  watch(options?: TranslateOptions): Promise<void>
  stopWatch(): void
}

export interface StatusOptions {
  /** Only these target locales; default all */
  locales?: string[]
}

export interface TranslateOptions {
  dry?: boolean
  /** Count pending work without translating, writing or estimating; no adapter, provider or key is needed */
  check?: boolean
  /** Legacy: fail after translating when anything was translated or failed */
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
  /** Values per locale written although they echo the source (names, codes, loanwords) */
  acceptedEchoes?: Record<string, number>
  /** Entry ids (`namespace::key::plural::variant`) of the accepted echoes per locale */
  acceptedEchoIds?: Record<string, string[]>
  /** `review: 'flagged'`: flagged items of all items per locale */
  reviewFlagged?: Record<string, { flagged: number; total: number }>
  /** Batch sizes the adapter lowered per locale (`ai.adaptiveBatch`) */
  batchSizeChanges?: Record<string, BatchSizeChange[]>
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

export interface MergeLocksOptions {
  sources: Array<{
    /** Path of an older lock file (any lock version) */
    file: string
    /** Namespace its entries get in this config ('' for the root namespace) */
    namespace: string
  }>
  dry?: boolean
}

export interface MergeLocksResult {
  /** Entries copied into the lock */
  added: number
  /** Entries already present with the same content */
  unchanged: number
  /** Entry ids already present with different content; the existing entry is kept */
  conflicts: string[]
  /** Whether the lock file was written */
  written: boolean
}
