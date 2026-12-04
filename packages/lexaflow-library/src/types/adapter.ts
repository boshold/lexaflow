import type { AdmissionResult } from '../core/checks/admission.js'
import type { MeaningConflict, MessageDiagnostic } from './message-gate.js'
import type { ConsistencyIndex } from '../core/consistency.js'
import type { LeftoverIndex } from '../core/leftover.js'
import type { ContextVariant, PluralForm } from './entry.js'
import type { ExecutionControlOptions } from '../core/execution-control.js'
import type { ResolvedPluralProfile } from '../core/plural-profile.js'

export type UsageBilling = 'free' | 'paid' | 'subscription'

export interface UsageObservationEvidence {
  cacheWrite5mTokens?: number | null
  cacheWrite1hTokens?: number | null
  noCacheTokens?: number | null
  cacheWriteTokens?: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens?: number | null
  model?: string
  pricingModel: string
  costUsd: number | null
  paidEquivalentUsd: number | null
}

/** What an AI request was for */
export type UsageRequestKind = 'translation' | 'retry' | 'review' | 'flagged-review'

export interface AdapterUsageAttempt {
  observations: UsageObservationEvidence[]
  /** AI adapter: what the request was for */
  kind?: UsageRequestKind
}

export interface AdapterUsage {
  attempts?: AdapterUsageAttempt[]
  requests: number
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens?: number | null
  costUsd: number | null
  paidEquivalentUsd: number | null
  model: string
  billing?: UsageBilling
}

export interface AdapterEstimate {
  requests: number
  inputTokens: number | null
  outputTokens: number | null
  /** Input tokens expected to be read from the prompt cache (part of `inputTokens`) */
  cacheReadTokens?: number | null
  costUsd: number | null
  paidEquivalentUsd: number | null
  model: string
  billing?: UsageBilling
  /** With `batch`: the share sent as a Message Batch at batch prices (part of the totals); the rest is synchronous follow-ups */
  batch?: { requests: number; paidEquivalentUsd: number | null }
  /** Likely spread of `paidEquivalentUsd` (= `mid`); `calibrated` once earlier runs of this model and language corrected it */
  range?: EstimateRange
}

export interface EstimateRange {
  low: number | null
  mid: number | null
  high: number | null
  calibrated: boolean
  /** Items of earlier runs behind the correction */
  calibrationItems?: number
}

export interface AdapterCapabilities {
  pluralGeneration?: boolean
  usage?: boolean
  /** Implements `review`: corrections for existing translations (`lexaflow review`) */
  review?: boolean
}

export interface TranslationAdapter {
  readonly name: string
  readonly capabilities?: AdapterCapabilities
  /** Whether this adapter can recheck a previously recorded meaning conflict in the current mode. */
  canResolveMeaningConflict?(operation: 'translate' | 'review'): boolean
  translateBatch(request: TranslateBatchRequest): Promise<TranslateBatchResult>
  estimate?(request: TranslateBatchRequest): Promise<AdapterEstimate>
  /** Message Batches (Anthropic): first-pass requests of all locales submitted at once, answered from the results */
  readonly batch?: AdapterBatchSupport
  /** Reviews existing translations and returns verified corrections only */
  review?(request: ReviewRequest): Promise<ReviewResult>
  estimateReview?(request: ReviewRequest): Promise<AdapterEstimate>
  checkStatus(control?: ExecutionControlOptions): Promise<AdapterStatus>
  validateConfig(config: unknown): void
}

export interface TranslateBatchRequest extends ExecutionControlOptions {
  /** In batch mode, record a synchronous provider dispatch before sending it. Cached batch results skip this. */
  beforeProviderDispatch?: () => Promise<void>
  texts: Array<{
    /** Opaque provider member ID, unique within the request; return unchanged */
    id: string
    /** full key path; used for `includeKeyContext` */
    key: string
    value: string
    context?: string
    example?: string
    note?: string
    maxLength?: number
    pluralForm?: PluralForm
    contextVariant?: ContextVariant
    generated?: boolean
    /** vue-i18n pipe plural: number of `|`-separated forms the translation must keep */
    pipePluralForms?: number
    /** With `output.pipePlurals: 'cldr'`: the target plural category of each form, in order */
    pipePluralCategories?: PluralForm[]
    /** Count message with a one-form source: equal forms collapse to one; a review correction may have one form */
    countMessage?: boolean
    pluralProfile?: ResolvedPluralProfile
    pluralFormIndex?: number
    countVariables?: readonly string[]
  }>
  sourceLocale: string
  targetLocale: string
  targetPluralForms?: PluralForm[]
  budget?: { maxCostUsd: number; spentUsd: number }
  /** First-pass requests are answered from the prepared Message Batch (`AdapterBatchSupport.prepare`) and estimated at batch prices */
  batch?: boolean
  /** No review pass for this request, whatever `review` is set to (hand-written locales) */
  skipReview?: boolean
  /**
   * `review: 'flagged'`: review memory; the checks the reviewer already accepted for this translation
   * (tokenized). Their flags are not sent again. The engine builds it from the lock
   */
  reviewedChecks?: (id: string, translation: string) => ReadonlySet<string>
  /**
   * Admission of answers by request id (tokenized, invisible characters stripped): the shared admission checks and
   * the write gate of each answer's group. Without it the adapter runs the admission-stage text checks alone
   */
  admit?: (answers: ReadonlyMap<string, string>, producer: 'translation' | 'review') => ReadonlyMap<string, AdmissionResult>
  /** `review: 'flagged'`: translations of the locale by source for the `inconsistent` flag; the engine builds it */
  consistency?: ConsistencyIndex
  /**
   * `review: 'flagged'`: other target locales with a value for the entry (request `id`) and how many keep it
   * unchanged, for the `unchanged` evidence; the engine builds it
   */
  unchangedElsewhere?: (id: string) => { unchanged: number; total: number }
  /** `review: 'flagged'`: source-language words of the locale for the `leftover` flag; the engine builds it */
  leftover?: {
    index: LeftoverIndex
    /** Outputs of the same entry (request `id`) in the other target locales of the run */
    otherTargets?: (id: string) => string[]
  }
}

export interface ReviewRequest extends ExecutionControlOptions {
  /** Request texts with the existing translation (tokenized like `value`) and the reasons it was flagged */
  texts: Array<TranslateBatchRequest['texts'][number] & { translation: string; flags: string[] }>
  sourceLocale: string
  targetLocale: string
  targetPluralForms?: PluralForm[]
  budget?: { maxCostUsd: number; spentUsd: number }
}

export interface ReviewResult {
  unresolvedMeaning?: Array<{ id: string; reason: MeaningConflict }>
  /** Verified corrections by request `id`, tokenized */
  corrections: Array<{ id: string; translatedValue: string }>
  /** Request ids the reviewer left unchanged (not in a failed request, no correction and no dropped correction) */
  confirmedIds: string[]
  /** Request items whose review request failed; they keep their translation */
  failed: number
  /** Corrections dropped by verification (placeholders, plural forms, echo, length) */
  dropped: number
  /** Request items not sent because the run stopped (budget, quota) */
  notSent: number
  usage?: AdapterUsage
  aborted?: { reason: 'quota' | 'budget' | 'fatal'; message: string }
}

/** The adapter lowered the batch size of a locale during a run */
export interface BatchSizeChange {
  /** Number of finished batches when the size was lowered */
  afterBatch: number
  from: number
  to: number
}

export interface TranslateBatchResult {
  /** A dispatched request failed without enough evidence to determine its charge. */
  unknownProviderCost?: boolean
  /** Candidate withheld because its reviewed meaning conflicts with the source. */
  unresolvedMeaning?: Array<{ id: string; reason: MeaningConflict }>
  translations: Array<{
    /** matches the request `id`; the field results are joined on */
    id: string
    translatedValue: string
    /** Optional display key; matching always uses the opaque id */
    key?: string
  }>
  billedCharacters?: number
  errors?: Array<{ id: string; error: string }>
  usage?: AdapterUsage
  /**
   * `notReviewed`: the stop came in the flagged review, after every translation; that many items were not reviewed.
   * `fatal`: the review model cannot be used (not found, auth); `message` names the cause
   */
  aborted?: { reason: 'quota' | 'budget' | 'fatal'; message: string; notReviewed?: number }
  /** Values written although they echo the source, after a single-item request with the echo hint */
  acceptedEchoes?: number
  /** Request ids of the accepted echoes */
  acceptedEchoIds?: string[]
  /** One-form values answered with equal pipe forms, accepted as one form without a retry */
  collapsedForms?: number
  /**
   * Count messages answered with forms of categories the locale's rule does not list, kept without them and without a
   * retry. Review corrections repaired the same way are not counted (like collapsed forms).
   */
  droppedForms?: number
  /** Answers accepted without a retry after their mis-decoded characters were repaired; review corrections are not counted */
  repairedEncoding?: number
  /** Notes on the call for the run's diagnostics (e.g. `ADMISSION_SOFT_BUDGET_EXHAUSTED`) */
  diagnostics?: MessageDiagnostic[]
  /** `review: 'flagged'`: items the qa checks flagged for review, of all items */
  reviewFlagged?: { flagged: number; total: number }
  /**
   * `review: 'flagged'`: values the reviewer confirmed (with the checks of their flags) or corrected (with the
   * checks that still flag the correction); the engine writes them to the review memory
   */
  reviewAccepted?: Array<{ id: string; checks: string[] }>
  batchSizeChanges?: BatchSizeChange[]
}

export interface AdapterStatus {
  available: boolean
  error?: string
  characterCount?: number
  characterLimit?: number
}

export interface BatchPrepareRequest extends ExecutionControlOptions {
  /** One request per locale, as the run sends them */
  requests: TranslateBatchRequest[]
  stateFile: string
  timeoutMs: number
  /** Id of the submitted batch when a crash lost it */
  adopt?: string
  maxCostUsd?: number
  /** Expected cost of the synchronous follow-ups */
  followUpUsd?: number
  /** Estimated batch price of one request, for requests the batch does not answer */
  batchRequestUsd?: number
}

export interface BatchPrepareResult {
  /** Requests submitted by this run */
  submitted: number
  /** Requests of a recorded batch this run resumed */
  resumed: number
  /** Requests answered from the results */
  replayable: number
  counts: { succeeded: number; errored: number; canceled: number; expired: number; dropped: number; unused: number }
  /** Real cost of every billed result at batch prices, also of results that were not used */
  costUsd: number | null
  /** Usage of every billed result not counted by an earlier run; replayed requests add nothing */
  usage?: AdapterUsage
  /** The same by the recorded locale of each result */
  usageByLocale?: Record<string, AdapterUsage>
  /** Cost of results an earlier run of this batch already counted */
  earlierCostUsd?: number
  stopped?: { reason: 'budget' | 'batch'; message: string }
}

export interface BatchControlRequest extends ExecutionControlOptions {
  stateFile: string
  /** `cancel` keeps the record, `discard` removes it, `discard-pending` removes only records without a batch id */
  mode: 'cancel' | 'discard' | 'discard-pending'
  timeoutMs: number
  adopt?: string
}

export interface AdapterBatchSupport {
  prepare(request: BatchPrepareRequest): Promise<BatchPrepareResult>
  /** Cancels the recorded batch and waits until it ended */
  cancel(request: BatchControlRequest): Promise<string>
  /**
   * Removes the record once every recorded request is settled: its locale was written (`settledLocales`), or no
   * current request matches it. Otherwise the record stays, so a rerun downloads the results again (free). true when removed.
   */
  finish(stateFile: string, settledLocales: ReadonlySet<string>): Promise<boolean>
}
