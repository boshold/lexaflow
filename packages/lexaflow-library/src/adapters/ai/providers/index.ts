import type { LanguageModel } from 'ai'
import type { AiConfig, AiProvider } from '../../../types/config.js'
import { anthropic } from './anthropic.js'
import { claudeCode } from './claude-code.js'
import { codex } from './codex.js'
import { google } from './google.js'
import { mistral } from './mistral.js'
import { openai } from './openai.js'
import type { ProviderDefinition, ProviderMeta } from './shared.js'

export type {
  DailyQuotaStop,
  FatalProviderError,
  ProviderDefinition,
  ProviderLimits,
  ProviderMeta,
} from './shared.js'

const PROVIDERS: Record<AiProvider, ProviderDefinition> = {
  google,
  mistral,
  anthropic,
  openai,
  'claude-code': claudeCode,
  codex,
}

export function getProviderDefinition(name: AiProvider): ProviderDefinition {
  return PROVIDERS[name]
}

export function resolveProvider(config: AiConfig): {
  model: LanguageModel
  reviewModel: LanguageModel
  meta: ProviderMeta
} {
  const definition = PROVIDERS[config.provider]
  return {
    model: definition.createModel(config, config.model),
    reviewModel: definition.createModel(config, config.reviewModel ?? config.model),
    meta: definition.meta,
  }
}
