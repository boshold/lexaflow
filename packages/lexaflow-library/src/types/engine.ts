export type { WatchSession } from './group-engine.js'
import type { GroupHumanEdits, GroupTranslationMode } from './group-engine.js'
import type { QaCheck } from './qa.js'
import type { PendingReason } from './work-planner.js'
import type { AdapterEstimate, AdapterUsage, BatchPrepareResult, BatchSizeChange } from './adapter.js'
import type { ExecutionControlOptions } from '../core/execution-control.js'

export type { LexaflowEngine } from './group-engine.js'

export interface StatusOptions {
  /** Only these target locales; default all */
  locales?: string[]
}

export interface TranslateOptions extends ExecutionControlOptions {
  mode?: GroupTranslationMode
  humanEdits?: GroupHumanEdits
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
  /** Anthropic: send the first pass of all locales as one Message Batch (default `ai.batch`) */
  batch?: boolean
  /** Minutes to wait for the batch before stopping; it keeps running and the next run resumes it (default 1440) */
  batchTimeoutMinutes?: number
  /** `cancel`: cancel the recorded batch and wait until it ended; `discard`: also remove the record. Nothing is translated */
  batchAction?: 'cancel' | 'discard' | 'discard-pending'
  /** Id of the submitted batch when a crash lost it before the id was recorded */
  batchAdopt?: string
}

/** A pending group as listed by `translate --check`, `--dry` and `status` */
export interface PendingGroup {
  locale: string
  namespace: string
  /** Runtime key, segments joined with `.` */
  key: string
  reason: PendingReason
}

export interface TranslateResult {
  toTranslate: number
  protected: number
  untracked: number
  invalid: number
  sourceFilesWritten: number
  diagnostics: import('./group-engine.js').GroupDiagnostic[]
  cancelled?: true
  deadlineExceeded?: true
  translated: number
  pending: number
  /** Outdated adopted or accepted values of hand-written locales; not pending */
  outdatedProtected?: number
  /** `--check` and `--dry`: pending groups, at most 50 per locale */
  pendingGroups?: PendingGroup[]
  /** `--check` and `--dry`: pending groups left out of `pendingGroups`, per locale (only locales that hit the cap) */
  pendingGroupsOmitted?: Record<string, number>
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
  /** Confirmed billed characters reported by the provider so far. */
  billedCharacters?: number
  estimate?: { perLocale: Record<string, AdapterEstimate>; total: AdapterEstimate }
  stopped?: { reason: 'quota' | 'budget' | 'batch' | 'fatal'; message: string; pending: number }
  /** With `batch`: the Message Batch of this run */
  batch?: BatchPrepareResult & { message?: string }
  /** Values per locale written although they echo the source (names, codes, loanwords) */
  acceptedEchoes?: Record<string, number>
  /** Runtime group ids of the accepted echoes per locale */
  acceptedEchoIds?: Record<string, string[]>
  /** `review: 'flagged'`: flagged items of all items per locale */
  reviewFlagged?: Record<string, { flagged: number; total: number }>
  /** Batch sizes the adapter lowered per locale (`ai.adaptiveBatch`) */
  batchSizeChanges?: Record<string, BatchSizeChange[]>
  /** One-form values per locale answered with equal pipe forms, accepted as one form without a retry */
  collapsedForms?: Record<string, number>
  /** Count messages per locale whose forms of unlisted categories were dropped without a retry */
  droppedForms?: Record<string, number>
  /** Answers per locale accepted after their mis-decoded characters were repaired */
  repairedEncoding?: Record<string, number>
  /** Pending values of count messages that still have one form where the locale has more plural forms */
  countPending?: number
  /** Locales of the run handled as hand-written (`handWrittenLocales`) */
  handWritten?: string[]
}

export interface StatusResult {
  diagnostics: import('./group-engine.js').GroupDiagnostic[]
  locales: Array<LocaleStatus>
  totalKeys: number
}

export interface LocaleStatus {
  invalid: number
  protected: number
  untracked: number
  countPending: number
  locale: string
  translated: number
  missing: number
  outdated: number
  /** Outdated adopted or accepted values of a hand-written locale; not pending */
  outdatedProtected?: number
  /** Pending groups of the locale, at most 50 */
  pendingGroups?: PendingGroup[]
  /** Pending groups of the locale left out of `pendingGroups` */
  pendingGroupsOmitted?: number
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
  /**
   * Origin of adopted values. `baseline` (default) protects them; `machine` keeps them replaceable when the source changes.
   * Refused for hand-written locales; never converts `human` states or changed values.
   */
  origin?: 'baseline' | 'machine'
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
  /** Always present: how many lock states adopt writes (or, with `dry`, would write) per origin */
  origins: { machine: number; baseline: number; human: number }
}

export interface AdoptResult {
  invalid: number
  diagnostics: import('./group-engine.js').GroupDiagnostic[]
  locales: AdoptLocaleResult[]
  /** Compatibility count; grouped adoption preserves other locale states */
  cleared: number
  /** Whether the lock file was written */
  written: boolean
}

export interface MergeLocksOptions {
  sources: Array<{
    /** Path of a grouped v8 lock file */
    file: string
    /** Namespace its groups get in this config ('' for the root namespace) */
    namespace: string
  }>
  dry?: boolean
}

export interface MergeLocksResult {
  diagnostics?: import('./group-engine.js').GroupDiagnostic[]
  /** Target states copied into the lock */
  added: number
  /** Target states already present with the same content */
  unchanged: number
  /** Canonical group/locale tuples with conflicting target states; the existing state is kept */
  conflicts: string[]
  /** Whether the lock file was written */
  written: boolean
}

export interface ReviewOptions extends ExecutionControlOptions {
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
  diagnostics?: import('./group-engine.js').GroupDiagnostic[]
  cancelled?: true
  deadlineExceeded?: true
  locales: ReviewLocaleResult[]
  /** Runtime group ids of the corrected values per locale */
  correctedIds: Record<string, string[]>
  duration: number
  usage?: { perLocale: Record<string, AdapterUsage>; total: AdapterUsage }
  estimate?: { perLocale: Record<string, AdapterEstimate>; total: AdapterEstimate }
  stopped?: { reason: 'quota' | 'budget' | 'fatal'; message: string }
}
