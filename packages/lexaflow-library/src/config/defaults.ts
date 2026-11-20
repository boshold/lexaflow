import { AiConfigSchema } from '../adapters/ai/schema.js'
import type { AiConfig, LexaflowConfig } from '../types/config.js'

export const DEFAULT_SOURCE_LOCALE = 'en'
export const DEFAULT_OUTPUT_DIR = 'locales'
export const DEFAULT_LOCK_FILE = '.lexaflow-lock.json'
export const DEFAULT_CONTEXT_SEPARATOR = ' > '

/** Config defaults; `schema.ts` and `buildDefaultConfig` both read them, so they cannot use the schema types. */
export const DEFAULT_INTERPOLATION = {
  prefix: '{{',
  suffix: '}}',
} as const

export const DEFAULT_OUTPUT = {
  namespaceMode: 'merge',
  indent: 2,
  sortKeys: true,
  flatKeys: false,
} as const

export const DEFAULT_WATCH = {
  debounce: 500,
} as const

export const DEFAULT_TRANSLATION = {
  mode: 'incremental',
  humanEdits: 'preserve',
  concurrency: 1,
  retries: 3,
  failureMode: 'continue',
} as const

export const DEFAULT_VALIDATION = {
  linkFallbackLocales: {},
  keyCollisions: true,
  crossFileCollisions: true,
  requiredSuffixes: [],
  orphanedKeys: 'warn',
  dollarCheck: true,
  consistentInterpolation: true,
} as const

/** Defaults of `ai`, read from its schema (the source of truth for provider settings) */
export const DEFAULT_AI: Omit<AiConfig, 'provider' | 'model' | 'apiKey' | 'tier' | 'reviewModel' | 'rateLimit'> = (() => {
  const { provider: _provider, ...defaults } = AiConfigSchema.parse({ provider: 'openai' })
  return defaults
})()

/** Default `outputFormat` when neither the config nor an integration sets one */
export const DEFAULT_OUTPUT_FORMAT = 'vue-i18n' as const
export const DEFAULT_ADAPTER: string = 'deepl'

type ConfigDefaults = Omit<LexaflowConfig, 'validation'> & { validation: Omit<LexaflowConfig['validation'], 'htmlMessages'> }

/** Defaults merged below user config; `validation.htmlMessages` is left out because it follows the final `outputFormat` */
export function buildConfigDefaults(): ConfigDefaults {
  return {
    sourceLocale: DEFAULT_SOURCE_LOCALE,
    targetLocales: [],
    handWrittenLocales: [],
    sourceFiles: [],
    outputFormat: DEFAULT_OUTPUT_FORMAT,
    outputDir: DEFAULT_OUTPUT_DIR,
    lockFile: DEFAULT_LOCK_FILE,
    interpolation: { ...DEFAULT_INTERPOLATION },
    contextSeparator: DEFAULT_CONTEXT_SEPARATOR,
    output: { ...DEFAULT_OUTPUT },
    watch: { ...DEFAULT_WATCH },
    translation: { ...DEFAULT_TRANSLATION },
    validation: { ...DEFAULT_VALIDATION, requiredSuffixes: [] },
    adapter: DEFAULT_ADAPTER,
  }
}

/** Built-in defaults: the resolved config of an empty project */
export function buildDefaultConfig(): LexaflowConfig {
  const defaults = buildConfigDefaults()
  return { ...defaults, validation: { ...defaults.validation, htmlMessages: 'allow' } }
}

/** `adapter` when none is set: `ai` if only an `ai` section exists, else `deepl`. */
export function defaultAdapter(config: { adapter?: unknown; ai?: unknown; deepl?: unknown }): 'ai' | 'deepl' | undefined {
  if (config.adapter !== undefined) return undefined
  return config.ai !== undefined && config.deepl === undefined ? 'ai' : 'deepl'
}
