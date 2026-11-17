import type { AdapterCapabilities, TranslationAdapter } from '../types/adapter.js'
import type { AiConfig, LexaflowConfig } from '../types/config.js'
import { DeepLAdapter } from './deepl/adapter.js'
import { resolveEnvVars } from '../utils/env.js'
import { ConfigError } from '../core/errors.js'
import { resolveAiProvider } from '../config/ai-provider.js'
import { isAiProviderSelected, isDeeplKeyDeferred } from '../config/resolve.js'
import { AiAdapter } from './ai/adapter.js'
import { AiConfigSchema } from './ai/schema.js'
import { DeepLConfigSchema } from '../config/schema.js'

function resolvedAiConfig(config: LexaflowConfig): AiConfig {
  if (isAiProviderSelected(config)) {
    const parsed = AiConfigSchema.safeParse(config.ai)
    if (!parsed.success) throw new ConfigError(`Invalid AI config: ${parsed.error.message}`)
    return parsed.data
  }
  const result = resolveAiProvider(config.ai ?? {})
  if (!result.resolved) {
    throw new ConfigError('AI_PROVIDER_UNRESOLVED: no AI provider selected. Set ai.provider or LEXAFLOW_AI_PROVIDER.')
  }
  return result.config
}

function isVueFormat(config: LexaflowConfig): boolean {
  return config.outputFormat === 'vue-i18n' || config.outputFormat === 'nuxt-i18n'
}

const BUILTIN_ADAPTERS: Record<string, (config: LexaflowConfig) => TranslationAdapter> = {
  deepl: (config) => {
    if (!config.deepl) {
      throw new ConfigError('DeepL adapter requires "deepl.apiKey" configuration')
    }
    const parsed = DeepLConfigSchema.safeParse(isDeeplKeyDeferred(config) ? resolveEnvVars(config.deepl, ['deepl']) : config.deepl)
    if (!parsed.success || parsed.data.apiKey.length === 0) throw new ConfigError('DeepL adapter requires "deepl.apiKey" configuration')
    return new DeepLAdapter(parsed.data, config.translation)
  },
  ai: config => new AiAdapter(resolvedAiConfig(config), config.translation, {
    interpolation: config.interpolation,
    pipePlurals: isVueFormat(config),
    pipePluralCategories: isVueFormat(config) && config.output.pipePlurals === 'cldr',
    protectVueI18nSyntax: isVueFormat(config),
    ...(config.qa && { qa: config.qa }),
  }),
}

export function resolveAdapter(
  adapter: string | TranslationAdapter,
  config: LexaflowConfig,
): TranslationAdapter {
  if (typeof adapter === 'string') {
    const factory = BUILTIN_ADAPTERS[adapter]
    if (!factory) {
      throw new Error(`Unknown adapter: "${adapter}". Available: ${Object.keys(BUILTIN_ADAPTERS).join(', ')}`)
    }
    return factory(config)
  }
  return adapter
}

const BUILTIN_CAPABILITIES: Record<string, AdapterCapabilities | undefined> = {
  ai: AiAdapter.capabilities,
}

/** Capabilities of the configured adapter, without building it (no provider or API key needed). */
export function adapterCapabilities(adapter: string | TranslationAdapter): AdapterCapabilities | undefined {
  return typeof adapter === 'string' ? BUILTIN_CAPABILITIES[adapter] : adapter.capabilities
}
