import { PROVIDER_INFO, aiKeyMissingError, isAiProvider } from '../adapters/ai/provider-info.js'
import { AiConfigSchema } from '../adapters/ai/schema.js'
import { ConfigError } from '../core/errors.js'
import type { AiConfig, AiFileConfig, AiProvider, AiProviderSettings, ProviderSelection } from '../types/config.js'
import { resolveEnvVars } from '../utils/env.js'
import { normalizeAiFileConfig } from './ai-normalize.js'
import { createLogger } from '../utils/logger.js'

const logger = createLogger('config')

export interface AiProviderSelectionInput {
  provider?: string
  providerSource?: 'flag' | 'picker'
  model?: string
  env?: NodeJS.ProcessEnv
  sources?: { local?: AiFileConfig; shared?: AiFileConfig }
}

export type AiProviderResolution =
  | { resolved: true; config: AiConfig; selection: ProviderSelection }
  | { resolved: false }

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value
}

function validProviderList(): string {
  return Object.keys(PROVIDER_INFO).join(', ')
}

function toProvider(name: string, origin: string): AiProvider {
  if (isAiProvider(name)) return name
  throw new ConfigError(
    `AI_PROVIDER_UNKNOWN: unknown AI provider "${name}" (from ${origin}). Valid providers: ${validProviderList()}`,
  )
}

function selectProvider(
  ai: AiFileConfig,
  input: AiProviderSelectionInput,
  env: NodeJS.ProcessEnv,
): { provider: AiProvider; source: ProviderSelection['source'] } | undefined {
  const flag = nonEmpty(input.provider)
  if (flag !== undefined) {
    const source = input.providerSource ?? 'flag'
    return { provider: toProvider(flag, source === 'picker' ? 'picker' : '--ai-provider'), source }
  }

  const fromEnv = nonEmpty(env.LEXAFLOW_AI_PROVIDER)
  if (fromEnv !== undefined) return { provider: toProvider(fromEnv, 'LEXAFLOW_AI_PROVIDER'), source: 'env' }

  if (ai.provider === undefined) return undefined
  return {
    provider: toProvider(ai.provider, 'ai.provider'),
    source: input.sources?.local?.provider !== undefined ? 'local' : 'shared',
  }
}

function selectModel(
  settings: AiProviderSettings,
  input: AiProviderSelectionInput,
  env: NodeJS.ProcessEnv,
): { model: string | undefined; modelSource: ProviderSelection['modelSource'] } {
  const flag = nonEmpty(input.model)
  if (flag !== undefined) return { model: flag, modelSource: 'flag' }
  const fromEnv = nonEmpty(env.LEXAFLOW_AI_MODEL)
  if (fromEnv !== undefined) return { model: fromEnv, modelSource: 'env' }
  if (settings.model !== undefined) return { model: settings.model, modelSource: 'config' }
  return { model: undefined, modelSource: 'default' }
}

function resolveApiKey(
  provider: AiProvider,
  settings: AiProviderSettings,
  configuredValue: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  if (configuredValue !== undefined) {
    const apiKey = nonEmpty(settings.apiKey)
    if (apiKey === undefined) throw aiKeyMissingError(provider, configuredValue)
    return apiKey
  }
  const apiKeyEnv = PROVIDER_INFO[provider].apiKeyEnv
  const apiKey = apiKeyEnv === undefined ? undefined : nonEmpty(env[apiKeyEnv])
  if (apiKey === undefined) throw aiKeyMissingError(provider)
  return apiKey
}

export function selectAiProvider(
  fileAi: AiFileConfig,
  input: AiProviderSelectionInput = {},
): ProviderSelection | undefined {
  const ai = normalizeAiFileConfig(fileAi) ?? {}
  const env = input.env ?? process.env
  const selected = selectProvider(ai, input, env)
  if (!selected) return undefined
  const { modelSource } = selectModel(ai.providers?.[selected.provider] ?? {}, input, env)
  return { ...selected, modelSource }
}

export function resolveAiProvider(fileAi: AiFileConfig, input: AiProviderSelectionInput = {}): AiProviderResolution {
  return resolveSelectedAi(fileAi, input, true)
}

export function resolveAiEstimateConfig(fileAi: AiFileConfig, input: AiProviderSelectionInput = {}): AiProviderResolution {
  return resolveSelectedAi(fileAi, input, false)
}

function resolveSelectedAi(fileAi: AiFileConfig, input: AiProviderSelectionInput, requireKey: boolean): AiProviderResolution {
  const ai = normalizeAiFileConfig(fileAi) ?? {}
  const env = input.env ?? process.env
  const selected = selectProvider(ai, input, env)
  if (!selected) return { resolved: false }

  const { provider, source } = selected
  const info = PROVIDER_INFO[provider]
  const isSubscription = info.kind === 'subscription'
  const rawSettings = ai.providers?.[provider] ?? {}
  if (isSubscription && (rawSettings.apiKey !== undefined || rawSettings.tier !== undefined)) {
    logger.debug(`Ignoring apiKey/tier for subscription provider "${provider}"`)
  }
  const { apiKey: _ignoredKey, tier: _ignoredTier, ...subscriptionSettings } = rawSettings
  const { apiKey: _estimateKey, ...estimateSettings } = rawSettings
  const settings: AiProviderSettings = resolveEnvVars(
    isSubscription ? subscriptionSettings : requireKey ? rawSettings : estimateSettings,
    ['ai', 'providers', provider],
    env,
  )
  const { model, modelSource } = selectModel(settings, input, env)
  const { providers: _providers, provider: _provider, model: _model, reviewModel: _reviewModel, apiKey: _apiKey, tier: _tier, ...shared } = ai

  const rateLimit = ai.rateLimit || settings.rateLimit ? { ...ai.rateLimit, ...settings.rateLimit } : undefined
  const reasoning = settings.reasoning ?? ai.reasoning
  const reviewReasoning = settings.reviewReasoning ?? ai.reviewReasoning
  const batchSize = settings.batchSize ?? ai.batchSize ?? info.defaultBatchSize

  const flat = {
    ...shared,
    provider,
    ...(model !== undefined && { model }),
    ...(settings.reviewModel !== undefined && { reviewModel: settings.reviewModel }),
    ...(!isSubscription && requireKey && { apiKey: resolveApiKey(provider, settings, rawSettings.apiKey, env) }),
    ...(!isSubscription && settings.tier !== undefined && { tier: settings.tier }),
    ...(reasoning !== undefined && { reasoning }),
    ...(reviewReasoning !== undefined && { reviewReasoning }),
    ...(batchSize !== undefined && { batchSize }),
    ...(rateLimit !== undefined && { rateLimit }),
  }

  const parsed = AiConfigSchema.safeParse(flat)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map(issue => `  - ${['ai', ...issue.path].join('.')}: ${issue.message}`)
      .join('\n')
    throw new ConfigError(`Invalid lexaflow config:\n${issues}`)
  }

  return { resolved: true, config: parsed.data, selection: { provider, source, modelSource } }
}
