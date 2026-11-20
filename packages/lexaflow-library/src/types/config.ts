import type { z } from 'zod'
import type { AI_PROVIDER_NAMES, AiConfigSchema, AiFileConfigSchema, AiProviderSettingsSchema, ReasoningLevelSchema } from '../adapters/ai/schema.js'
import type { DeepLConfigSchema, LexaflowConfigSchema } from '../config/schema.js'

// Config types are derived from the schemas: `z.output` for resolved config, `z.input` for what users write.

/** Resolved config: every default applied */
export type LexaflowConfig = z.output<typeof LexaflowConfigSchema>

export type InterpolationConfig = LexaflowConfig['interpolation']
export type SourceConfig = NonNullable<LexaflowConfig['source']>
export type OutputConfig = LexaflowConfig['output']
export type WatchConfig = LexaflowConfig['watch']
export type TranslationConfig = LexaflowConfig['translation']
export type ValidationConfig = LexaflowConfig['validation']

export type AiProvider = typeof AI_PROVIDER_NAMES[number]
export type AiTier = 'free' | 'paid'
/** `$VAR` reference, resolved when the provider is selected. */
export type EnvReference = `$${string}`
export type ReasoningLevel = z.output<typeof ReasoningLevelSchema>

/** Resolved settings of the selected provider */
export type AiConfig = z.output<typeof AiConfigSchema>
/** `ai` as written in a config file: provider optional, settings per provider, `$VAR` tiers */
export type AiFileConfig = z.input<typeof AiFileConfigSchema>
export type AiProviderSettings = z.input<typeof AiProviderSettingsSchema>
export type AiRateLimit = NonNullable<AiConfig['rateLimit']>
/** A list for every locale, or a map with `'*'` for every locale plus entries per target locale */
export type CustomInstructions = AiConfig['customInstructions']
/** Term note with further source forms: plain, `*head` (end of a longer word) or `start*` (start of a word) */
export type TermNoteConfig = AiConfig['termNotes'][string]

export type DeepLConfig = z.output<typeof DeepLConfigSchema>

/** Config an adapter is built from: `ai` may still be file-shaped while the provider is undecided */
export type AdapterConfig = Omit<LexaflowConfig, 'ai'> & { ai?: LexaflowConfig['ai'] | AiFileConfig }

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
