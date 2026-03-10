import { loadConfig } from 'c12'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { LexaflowConfig } from '../types/config.js'
import { LexaflowConfigSchema } from './schema.js'
import { resolveEnvVars } from '../utils/env.js'
import { buildDefaultConfig } from './defaults.js'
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
    ...buildDefaultConfig(),
    ...fileConfig,
    ...options.overrides,
  }

  // Resolve $ENV_VAR references
  const resolved = resolveEnvVars(merged)

  // Validate with Zod
  const result = LexaflowConfigSchema.safeParse(resolved)
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`).join('\n')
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
