import type { GroupHumanEdits, GroupTranslationMode } from './group-engine.js'
import type { PluralForm } from './entry.js'
import type { TranslationAdapter } from './adapter.js'
import type { QaConfig } from './qa.js'

export interface LexaflowConfig {
  sourceLocale: string
  targetLocales: string[]
  /** Target locales written by people: only missing and source-changed values are translated, nothing is reviewed */
  handWrittenLocales?: string[]
  sourceFiles: string[]
  source?: SourceConfig
  outputFormat: 'vue-i18n' | 'i18next' | 'nuxt-i18n'
  outputDir: string
  lockFile: string
  interpolation: InterpolationConfig
  contextSeparator: string
  output: OutputConfig
  watch: WatchConfig
  translation: TranslationConfig
  validation: ValidationConfig
  qa?: QaConfig
  adapter: string | TranslationAdapter
  deepl?: Omit<DeepLConfig, 'apiKey'> & { apiKey?: string }
  ai?: AiFileConfig
}

export type AiProvider = 'google' | 'mistral' | 'anthropic' | 'openai' | 'claude-code' | 'codex'
export type AiTier = 'free' | 'paid'
/** `$VAR` reference, resolved when the provider is selected. */
export type EnvReference = `$${string}`
export type ReasoningLevel = 'provider-default' | 'none' | 'minimal' | 'low' | 'medium' | 'high'

/** A list for every locale, or a map with `'*'` for every locale plus entries per target locale */
export type CustomInstructions = string[] | Record<string, string[]>

/** Term note with further source forms: plain, `*head` (end of a longer word) or `start*` (start of a word) */
export interface TermNoteConfig {
  note: string
  forms?: string[]
}

export interface AiConfig {
  provider: AiProvider
  model?: string
  apiKey?: string
  tier?: AiTier
  reasoning: ReasoningLevel
  /** `true`: every batch; `'flagged'`: only items the qa warning checks flag */
  review: boolean | 'flagged'
  reviewModel?: string
  reviewReasoning: ReasoningLevel
  temperature: number
  formality: 'default' | 'more' | 'less' | 'prefer_more' | 'prefer_less'
  formalityPerLocale: Record<string, string>
  glossary: Record<string, Record<string, string>>
  /** Source term to a note on its meaning in this product, sent with batches whose source contains the term */
  termNotes: Record<string, string | TermNoteConfig>
  customInstructions: CustomInstructions
  includeKeyContext: boolean
  batchSize: number
  /** Share of source words (four or more letters) left unchanged that rejects a translation; 1 disables near echoes */
  echoThreshold: number
  /** Halve the batch size of a locale after batches keep failing verification */
  adaptiveBatch: boolean
  /** Anthropic: mark the instructions as a cached prompt prefix (default true) */
  promptCache?: boolean
  /** Estimate only: share of values the qa checks flag for `review: 'flagged'` (default 0.02) */
  reviewFlaggedShare?: number
  /** Anthropic: send the first pass as a Message Batch (half price, results within minutes to hours) */
  batch?: boolean
  rateLimit?: AiRateLimit
}

export interface ProviderSelection {
  provider: AiProvider
  source: 'flag' | 'env' | 'local' | 'shared' | 'picker'
  modelSource: 'flag' | 'env' | 'config' | 'default'
}

export interface ProviderDetection {
  provider: AiProvider
  kind: 'api' | 'subscription'
  state: 'ready' | 'missing-key' | 'missing-sdk' | 'missing-cli' | 'not-logged-in' | 'unknown'
  hint?: string
  label: string
}

export interface AiRateLimit {
  rpm?: number
  tpm?: number
  rpd?: number
}

export interface AiProviderSettings {
  model?: string
  reviewModel?: string
  apiKey?: string
  tier?: AiTier | EnvReference
  reasoning?: ReasoningLevel
  reviewReasoning?: ReasoningLevel
  rateLimit?: AiRateLimit
  batchSize?: number
}

export interface AiFileConfig {
  provider?: AiProvider
  providers?: Partial<Record<AiProvider, AiProviderSettings>>
  model?: string
  apiKey?: string
  tier?: AiTier | EnvReference
  reasoning?: ReasoningLevel
  review?: boolean | 'flagged'
  reviewModel?: string
  reviewReasoning?: ReasoningLevel
  temperature?: number
  formality?: AiConfig['formality']
  formalityPerLocale?: Record<string, string>
  glossary?: Record<string, Record<string, string>>
  termNotes?: Record<string, string | TermNoteConfig>
  customInstructions?: CustomInstructions
  includeKeyContext?: boolean
  batchSize?: number
  echoThreshold?: number
  adaptiveBatch?: boolean
  promptCache?: boolean
  reviewFlaggedShare?: number
  /** Anthropic: send the first pass as a Message Batch (half price, results within minutes to hours) */
  batch?: boolean
  rateLimit?: AiRateLimit
}

export interface InterpolationConfig {
  prefix: string
  suffix: string
}

export interface SourceConfig {
  /** Source path pattern with `{namespace}` and `{locale}`; names namespaces by folder instead of file basename */
  path?: string
}

export interface OutputConfig {
  namespaceMode: 'merge' | 'separate'
  /** Output path pattern with `{outputDir}`, `{namespace}`, `{locale}`; overrides the `namespaceMode` preset */
  path?: string
  /**
   * vue-i18n pipe plurals: `'source'` keeps the source form count (vue-i18n default rules),
   * `'cldr'` uses the target locale's integer plural categories (custom `pluralRules`).
   */
  pipePlurals?: 'source' | 'cldr'
  /** Per-locale plural categories for `pipePlurals: 'cldr'`, replacing the derived ones */
  pluralForms?: Record<string, PluralForm[]>
  /**
   * With `pipePlurals: 'cldr'`: `'last'` (default) maps decimal-only categories to the last form,
   * `'cldr'` gives them their own form; use `pluralRulesFor` as vue-i18n `pluralRules`
   */
  pluralDecimals?: 'last' | 'cldr'
  /**
   * With `pipePlurals: 'cldr'`: a one-form source with a placeholder of one of these names is a count
   * message and gets the target locale's plural forms. Default `['count', 'n']`; `[]` turns this off
   */
  countVariables?: string[]
  indent: number
  sortKeys: boolean
  flatKeys: boolean
}

export interface WatchConfig {
  debounce: number
}

export interface TranslationConfig {
  mode?: GroupTranslationMode
  humanEdits?: GroupHumanEdits
  concurrency: number
  retries: number
  failureMode: 'continue' | 'abort'
  maxCost?: number
  fillPluralForms?: boolean
}

export interface ValidationConfig {
  linkFallbackLocales?: Record<string, string[]>
  htmlMessages?: 'reject' | 'allow'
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
