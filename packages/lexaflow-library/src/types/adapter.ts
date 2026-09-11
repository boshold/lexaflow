export interface TranslationAdapter {
  readonly name: string
  translateBatch(request: TranslateBatchRequest): Promise<TranslateBatchResult>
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
  }>
  sourceLocale: string
  targetLocale: string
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
}

export interface AdapterStatus {
  available: boolean
  characterCount?: number
  characterLimit?: number
}
