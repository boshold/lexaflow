import type { InterpolationConfig, OutputConfig, TranslationConfig, ValidationConfig, WatchConfig } from '../types/config.js'

export const DEFAULT_SOURCE_LOCALE = 'en'
export const DEFAULT_OUTPUT_DIR = 'locales'
export const DEFAULT_LOG_FILE = '.lexaflow-log.json'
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
  concurrency: 3,
  retries: 3,
  failureMode: 'continue',
}

export const DEFAULT_VALIDATION: ValidationConfig = {
  keyCollisions: true,
  crossFileCollisions: true,
  requiredSuffixes: [],
  orphanedKeys: 'warn',
  dollarCheck: true,
  consistentInterpolation: true,
}
