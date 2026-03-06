import { loadConfig } from 'c12'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { LexaflowConfig } from '../types/config.js'
import { LexaflowConfigSchema } from './schema.js'
import { resolveEnvVars } from '../utils/env.js'
import {
  DEFAULT_SOURCE_LOCALE,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_LOG_FILE,
  DEFAULT_CONTEXT_SEPARATOR,
  DEFAULT_INTERPOLATION,
  DEFAULT_OUTPUT,
  DEFAULT_WATCH,
  DEFAULT_TRANSLATION,
  DEFAULT_VALIDATION,
} from './defaults.js'
import { createLogger } from '../utils/logger.js'

const logger = createLogger('config')

export interface LoadConfigOptions {
  configFile?: string
  overrides?: Partial<LexaflowConfig>
  cwd?: string
}

export async function loadLexaflowConfig(options: LoadConfigOptions = {}): Promise<LexaflowConfig> {
  const cwd = options.cwd ?? process.cwd()

  const { config: fileConfig } = await loadConfig<Partial<LexaflowConfig>>({
    name: 'lexaflow',
    cwd,
    configFile: options.configFile,
    dotenv: true,
  })

  const merged = {
    sourceLocale: DEFAULT_SOURCE_LOCALE,
    targetLocales: [] as string[],
    sourceFiles: [] as string[],
    outputFormat: 'vue-i18n' as const,
    outputDir: DEFAULT_OUTPUT_DIR,
    logFile: DEFAULT_LOG_FILE,
    interpolation: { ...DEFAULT_INTERPOLATION },
    contextSeparator: DEFAULT_CONTEXT_SEPARATOR,
    output: { ...DEFAULT_OUTPUT },
    watch: { ...DEFAULT_WATCH },
    translation: { ...DEFAULT_TRANSLATION },
    validation: { ...DEFAULT_VALIDATION },
    adapter: 'deepl' as string,
    ...fileConfig,
    ...options.overrides,
  }

  // Resolve $ENV_VAR references
  const resolved = resolveEnvVars(merged)

  // Validate with Zod
  const result = LexaflowConfigSchema.safeParse(resolved)
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n')
    throw new Error(`Invalid lexaflow config:\n${issues}`)
  }

  return result.data as LexaflowConfig
}

/**
 * Detect framework from package.json dependencies.
 */
export function detectFramework(cwd: string): 'vue-i18n' | 'i18next' | 'nuxt-i18n' | undefined {
  try {
    const pkgPath = resolve(cwd, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies }

    if (allDeps['@nuxtjs/i18n'] || allDeps['nuxt-i18n']) return 'nuxt-i18n'
    if (allDeps['vue-i18n']) return 'vue-i18n'
    if (allDeps['i18next']) return 'i18next'
  } catch {
    // no package.json or parse error
  }
  return undefined
}
