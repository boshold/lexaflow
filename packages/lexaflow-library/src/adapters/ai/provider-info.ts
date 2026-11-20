import { ConfigError } from '../../core/errors.js'
import type { AiConfig, AiProvider, AiTier } from '../../types/config.js'

export interface ProviderInfo {
  kind: 'api' | 'subscription'
  label: string
  apiKeyEnv?: string
  sdkPackage?: string
  defaultTier: AiTier
  defaultModel: string
  pricingProviderId: string
  maxConcurrency?: number
  defaultBatchSize?: number
  /** Estimate only: tokens the API adds per request besides the output schema (format prompt, framing) */
  requestOverheadTokens?: number
  /** Estimate only: provider tokens per o200k_base token of the prompt, measured with the provider's token counter */
  inputTokenFactor?: number
  /** Estimate only: provider tokens per o200k_base token of the answer (target-language text) */
  outputTokenFactor?: number
  /** Prompt caching needs an explicit `cache_control` marker on the instructions (Anthropic API) */
  explicitPromptCache?: boolean
}

export const PROVIDER_INFO: Record<AiProvider, ProviderInfo> = {
  google: {
    kind: 'api',
    label: 'Gemini API',
    apiKeyEnv: 'GOOGLE_AI_TOKEN',
    defaultTier: 'free',
    defaultModel: 'gemini-3.6-flash',
    pricingProviderId: 'google',
  },
  mistral: {
    kind: 'api',
    label: 'Mistral API',
    apiKeyEnv: 'MISTRAL_AI_TOKEN',
    defaultTier: 'free',
    defaultModel: 'mistral-small-latest',
    pricingProviderId: 'mistral',
  },
  anthropic: {
    kind: 'api',
    label: 'Anthropic API',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    defaultTier: 'paid',
    defaultModel: 'claude-haiku-5-5',
    pricingProviderId: 'anthropic',
    // 300 measured with the plain translation schema (116 tokens), which is now counted per request
    requestOverheadTokens: 184,
    inputTokenFactor: 1.58,
    // Answers are JSON: measured 1.66 to 1.86 per o200k token of the whole answer on haiku-5-5 (2026-11)
    outputTokenFactor: 1.75,
    explicitPromptCache: true,
  },
  openai: {
    kind: 'api',
    label: 'OpenAI API',
    apiKeyEnv: 'OPENAI_API_KEY',
    defaultTier: 'paid',
    defaultModel: 'gpt-6-luna',
    pricingProviderId: 'openai',
  },
  'claude-code': {
    kind: 'subscription',
    label: 'Claude subscription',
    sdkPackage: '@anthropic-ai/claude-agent-sdk',
    defaultTier: 'paid',
    defaultModel: 'claude-haiku-5-5',
    pricingProviderId: 'anthropic',
    maxConcurrency: 2,
    requestOverheadTokens: 1300,
  },
  'codex': {
    kind: 'subscription',
    label: 'ChatGPT subscription',
    sdkPackage: '@openai/codex-sdk',
    defaultTier: 'paid',
    defaultModel: 'gpt-6-luna',
    pricingProviderId: 'openai',
    maxConcurrency: 2,
    defaultBatchSize: 80,
    requestOverheadTokens: 12000,
  },
}

// Models that reject sampling parameters (the SDK drops `temperature` with a warning), 2026-11.
const MODELS_WITHOUT_TEMPERATURE: readonly RegExp[] = [
  /claude-(?:opus|sonnet|haiku|fable)-5(?:-|$)/,
  /claude-opus-4-[78](?:-|$)/,
  /^o\d/,
  /^gpt-5(?:-|$)/,
  /^gpt-(?:[6-9]|\d{2,})(?:\.|-|$)/,
]

export function acceptsTemperature(model: string): boolean {
  return !MODELS_WITHOUT_TEMPERATURE.some(pattern => pattern.test(model))
}

export function isAiProvider(value: string): value is AiProvider {
  return Object.hasOwn(PROVIDER_INFO, value)
}

export function effectiveTier(config: Pick<AiConfig, 'provider' | 'tier'>): AiTier {
  return config.tier ?? PROVIDER_INFO[config.provider].defaultTier
}

export function aiKeyMissingError(provider: AiProvider, configuredValue?: string): ConfigError {
  if (configuredValue !== undefined) {
    // Only an env reference is safe to show; a literal value may be a key
    const reference = /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(configuredValue) ? ` ("${configuredValue}")` : ''
    return new ConfigError(
      `AI_KEY_MISSING: ai.providers.${provider}.apiKey${reference} resolved to an empty value`,
    )
  }
  const env = PROVIDER_INFO[provider].apiKeyEnv
  return new ConfigError(
    `AI_KEY_MISSING: no API key for provider "${provider}"${env ? `; set ${env} or ai.providers.${provider}.apiKey` : ''}`,
  )
}
