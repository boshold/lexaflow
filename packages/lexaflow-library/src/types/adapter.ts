export interface TranslationAdapter {
  readonly name: string
  translateBatch(request: TranslateBatchRequest): Promise<TranslateBatchResult>
  checkStatus(): Promise<AdapterStatus>
  validateConfig(config: unknown): void
}

export interface TranslateBatchRequest {
  texts: Array<{ key: string; value: string; context?: string; example?: string }>
  sourceLocale: string
  targetLocale: string
}

export interface TranslateBatchResult {
  translations: Array<{ key: string; translatedValue: string }>
  billedCharacters?: number
  errors?: Array<{ key: string; error: string }>
}

export interface AdapterStatus {
  available: boolean
  characterCount?: number
  characterLimit?: number
}
