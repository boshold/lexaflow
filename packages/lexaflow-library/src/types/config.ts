import type { TranslationAdapter } from './adapter.js'

export interface LexaflowConfig {
  sourceLocale: string
  targetLocales: string[]
  sourceFiles: string[]
  outputFormat: 'vue-i18n' | 'i18next' | 'nuxt-i18n'
  outputDir: string
  lockFile: string
  interpolation: InterpolationConfig
  contextSeparator: string
  output: OutputConfig
  watch: WatchConfig
  translation: TranslationConfig
  validation: ValidationConfig
  adapter: string | TranslationAdapter
  deepl?: DeepLConfig
  ai?: AiConfig
}

export type AiProvider = 'google' | 'mistral'
export type AiTier = 'free' | 'paid'
export type ReasoningLevel = 'provider-default' | 'none' | 'minimal' | 'low' | 'medium' | 'high'

export interface AiConfig {
  provider: AiProvider
  model?: string
  apiKey: string
  tier: AiTier
  reasoning: ReasoningLevel
  review: boolean
  reviewModel?: string
  reviewReasoning: ReasoningLevel
  temperature: number
  formality: 'default' | 'more' | 'less' | 'prefer_more' | 'prefer_less'
  formalityPerLocale: Record<string, string>
  glossary: Record<string, Record<string, string>>
  customInstructions: string[]
  includeKeyContext: boolean
  batchSize: number
  rateLimit?: {
    rpm?: number
    tpm?: number
    rpd?: number
  }
}

export interface InterpolationConfig {
  prefix: string
  suffix: string
}

export interface OutputConfig {
  namespaceMode: 'merge' | 'separate'
  indent: number
  sortKeys: boolean
  flatKeys: boolean
}

export interface WatchConfig {
  debounce: number
}

export interface TranslationConfig {
  concurrency: number
  retries: number
  failureMode: 'continue' | 'abort'
  maxCost?: number
  fillPluralForms?: boolean
}

export interface ValidationConfig {
  keyCollisions: boolean
  crossFileCollisions: boolean
  requiredSuffixes: string[]
  orphanedKeys: 'warn' | 'error' | 'ignore'
  dollarCheck: boolean
  consistentInterpolation: boolean
}

export interface DeepLConfig {
  apiKey: string
  freeApi: boolean
  modelType: 'quality_optimized' | 'latency_optimized' | 'prefer_quality_optimized'
  formality: 'default' | 'more' | 'less' | 'prefer_more' | 'prefer_less'
  formalityPerLocale: Record<string, string>
  splitSentences: '0' | '1' | 'nonewlines'
  glossaryIds: Record<string, string>
  customInstructions: string[]
  batchSize: number
  includeKeyContext: boolean
}
