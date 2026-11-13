import type { ContextVariant, PluralForm } from './entry.js'

export type UsageBilling = 'free' | 'paid' | 'subscription'

export interface AdapterUsage {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  costUsd: number | null
  paidEquivalentUsd: number | null
  model: string
  billing?: UsageBilling
}

export interface AdapterEstimate {
  requests: number
  inputTokens: number
  outputTokens: number
  costUsd: number | null
  paidEquivalentUsd: number | null
  model: string
  billing?: UsageBilling
}

export interface AdapterCapabilities {
  pluralGeneration?: boolean
  usage?: boolean
}

export interface TranslationAdapter {
  readonly name: string
  readonly capabilities?: AdapterCapabilities
  translateBatch(request: TranslateBatchRequest): Promise<TranslateBatchResult>
  estimate?(request: TranslateBatchRequest): Promise<AdapterEstimate>
  checkStatus(): Promise<AdapterStatus>
  validateConfig(config: unknown): void
}

export interface TranslateBatchRequest {
  texts: Array<{
    /** `entryId(entry)` = `namespace::key::plural::variant`; unique within the request */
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
  }>
  sourceLocale: string
  targetLocale: string
  targetPluralForms?: PluralForm[]
  budget?: { maxCostUsd: number; spentUsd: number }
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
    /** @deprecated join by `id`; retained for legacy adapters that emit `key` only */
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
  batchSizeChanges?: BatchSizeChange[]
}

export interface AdapterStatus {
  available: boolean
  error?: string
  characterCount?: number
  characterLimit?: number
}
