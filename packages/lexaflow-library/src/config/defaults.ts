import { DEFAULT_ECHO_THRESHOLD } from '../core/echo.js'
import type { AiConfig, LexaflowConfig, InterpolationConfig, OutputConfig, TranslationConfig, ValidationConfig, WatchConfig } from '../types/config.js'

export const DEFAULT_SOURCE_LOCALE = 'en'
export const DEFAULT_OUTPUT_DIR = 'locales'
export const DEFAULT_LOCK_FILE = '.lexaflow-lock.json'
export const DEFAULT_CONTEXT_SEPARATOR = ' > '

export const DEFAULT_INTERPOLATION: InterpolationConfig = {
  prefix: '{{',
  suffix: '}}',
}

export const DEFAULT_OUTPUT: OutputConfig = {
  namespaceMode: 'merge',
  indent: 2,
  sortKeys: true,
  flatKeys: false,
}

export const DEFAULT_WATCH: WatchConfig = {
  debounce: 500,
}

export const DEFAULT_TRANSLATION: TranslationConfig = {
  mode: 'incremental',
  humanEdits: 'preserve',
  concurrency: 1,
  retries: 3,
  failureMode: 'continue',
}

export const DEFAULT_VALIDATION: ValidationConfig = {
  linkFallbackLocales: {},
  keyCollisions: true,
  crossFileCollisions: true,
  requiredSuffixes: [],
  orphanedKeys: 'warn',
  dollarCheck: true,
  consistentInterpolation: true,
}

export const DEFAULT_AI: Omit<AiConfig, 'provider' | 'model' | 'apiKey' | 'tier' | 'reviewModel' | 'rateLimit'> = {
  reasoning: 'none',
  review: true,
  reviewReasoning: 'low',
  temperature: 0.2,
  formality: 'prefer_more',
  formalityPerLocale: {},
  glossary: {},
  termNotes: {},
  customInstructions: [],
  includeKeyContext: true,
  batchSize: 40,
  echoThreshold: DEFAULT_ECHO_THRESHOLD,
  adaptiveBatch: true,
  promptCache: true,
}

export function buildDefaultConfig(): LexaflowConfig {
  return {
    sourceLocale: DEFAULT_SOURCE_LOCALE,
    targetLocales: [],
    sourceFiles: [],
    outputFormat: 'vue-i18n',
    outputDir: DEFAULT_OUTPUT_DIR,
    lockFile: DEFAULT_LOCK_FILE,
    interpolation: { ...DEFAULT_INTERPOLATION },
    contextSeparator: DEFAULT_CONTEXT_SEPARATOR,
    output: { ...DEFAULT_OUTPUT },
    watch: { ...DEFAULT_WATCH },
    translation: { ...DEFAULT_TRANSLATION },
    validation: { ...DEFAULT_VALIDATION },
    adapter: 'deepl',
  }
}

/** `adapter` when none is set: `ai` if only an `ai` section exists, else `deepl`. */
export function defaultAdapter(config: { adapter?: unknown; ai?: unknown; deepl?: unknown }): 'ai' | 'deepl' | undefined {
  if (config.adapter !== undefined) return undefined
  return config.ai !== undefined && config.deepl === undefined ? 'ai' : 'deepl'
}
