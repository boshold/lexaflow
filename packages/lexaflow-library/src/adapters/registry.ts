import type { TranslationAdapter } from '../types/adapter.js'
import type { LexaflowConfig } from '../types/config.js'
import { DeepLAdapter } from './deepl/adapter.js'
import { AiConfigSchema } from './ai/schema.js'
import { AiAdapter } from './ai/adapter.js'

const BUILTIN_ADAPTERS: Record<string, (config: LexaflowConfig) => TranslationAdapter> = {
  deepl: (config) => {
    if (!config.deepl) {
      throw new Error('DeepL adapter requires "deepl" configuration section')
    }
    return new DeepLAdapter(config.deepl, config.translation)
  },
  ai: (config) => {
    if (!config.ai) {
      throw new Error('AI adapter requires "ai" configuration section')
    }
    AiConfigSchema.parse(config.ai)
    return new AiAdapter(config.ai, config.translation, { interpolation: config.interpolation })
  },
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
