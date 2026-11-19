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

export interface AdapterUsageAttempt {
  observations: UsageObservationEvidence[]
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
  translateBatch(request: TranslateBatchRequest): Promise<TranslateBatchResult>
  estimate?(request: TranslateBatchRequest): Promise<AdapterEstimate>
  /** Reviews existing translations and returns verified corrections only */
  review?(request: ReviewRequest): Promise<ReviewResult>
  estimateReview?(request: ReviewRequest): Promise<AdapterEstimate>
  checkStatus(control?: ExecutionControlOptions): Promise<AdapterStatus>
  validateConfig(config: unknown): void
}

export interface TranslateBatchRequest extends ExecutionControlOptions {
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
  /** No review pass for this request, whatever `review` is set to (hand-written locales) */
  skipReview?: boolean
  /**
   * `review: 'flagged'`: review memory; the checks the reviewer already accepted for this translation
   * (tokenized). Their flags are not sent again. The engine builds it from the lock
   */
  reviewedChecks?: (id: string, translation: string) => ReadonlySet<string>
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
  aborted?: { reason: 'quota' | 'budget'; message: string }
}

/** The adapter lowered the batch size of a locale during a run */
export interface BatchSizeChange {
  /** Number of finished batches when the size was lowered */
  afterBatch: number
  from: number
  to: number
}

export interface TranslateBatchResult {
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
  aborted?: { reason: 'quota' | 'budget'; message: string }
  /** Values written although they echo the source, after a single-item request with the echo hint */
  acceptedEchoes?: number
  /** Request ids of the accepted echoes */
  acceptedEchoIds?: string[]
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
