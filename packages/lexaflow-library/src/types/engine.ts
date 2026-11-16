import type { QaCheck, QaOptions, QaResult } from './qa.js'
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
  /** Sends values with qa findings to the review model and writes back verified corrections only */
  review(options?: ReviewOptions): Promise<ReviewRunResult>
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
  /** Pending values of count messages that still have one form where the locale has more plural forms */
  countPending?: number
  /** Locales of the run handled as hand-written (`handWrittenLocales`) */
  handWritten?: string[]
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
  /** Listed in `handWrittenLocales`: hand edits are not drift */
  handWritten?: boolean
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

export interface ReviewOptions {
  /** Target locales; default all */
  locales?: string[]
  /** Key glob */
  keys?: string
  /** Only findings of these checks (of `REVIEW_CHECKS`); default all of them */
  checks?: QaCheck[]
  /** Fingerprints of accepted findings (`parseQaBaseline`); these findings are not sent */
  baseline?: ReadonlySet<string>
  /** Count values and estimate the cost; send nothing, write nothing */
  dry?: boolean
  maxCost?: number
  /** Ignore the review memory: send values the reviewer already accepted */
  recheck?: boolean
  /**
   * `warning`: send only findings of severity warning or error, also for checks named in `checks` and for
   * `leftover`. Default `info`: named checks and `leftover` are sent from info on
   */
  minSeverity?: 'info' | 'warning'
}

export interface ReviewLocaleResult {
  locale: string
  /** Values with a finding of a reviewed check */
  selected: number
  /** Values to send after the skips below; with `dry`, the values a run would send */
  toReview: number
  /** Values sent to the review model; 0 with `dry` and when the run stopped before reaching the locale */
  reviewed: number
  /** Values of `toReview` not sent because the run stopped (budget, quota) */
  notSent: number
  /** Values written with a verified correction */
  corrected: number
  /** Reviewed values without a correction */
  unchanged: number
  /** Corrections dropped by verification */
  dropped: number
  /** Values whose review request failed */
  failed: number
  /** Selected values not sent */
  skipped: {
    /** Values of a hand-written locale (`handWrittenLocales`); never reviewed */
    handWritten?: number
    /** Hand edits accepted with `adopt` */
    adopted: number
    /** New or changed source, or no translation in the lock; `translate` handles them */
    pending: number
    /** Output differs from the lock; `translate` re-translates them */
    drifted: number
    /** Accepted by an earlier review with the same value and checks (review memory); `recheck` sends them */
    reviewed: number
    /** Placeholder, literal or plural form findings, or tokens that do not match the source */
    structural: number
  }
}

export interface ReviewRunResult {
  locales: ReviewLocaleResult[]
  /** Entry ids of the corrected values per locale */
  correctedIds: Record<string, string[]>
  duration: number
  usage?: { perLocale: Record<string, AdapterUsage>; total: AdapterUsage }
  estimate?: { perLocale: Record<string, AdapterEstimate>; total: AdapterEstimate }
  stopped?: { reason: 'quota' | 'budget'; message: string }
}
