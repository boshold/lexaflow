import type { LexaflowConfig } from '../types/config.js'
import type { LexaflowEngine, TranslateOptions, TranslateResult, StatusResult } from '../types/engine.js'
import type { ValidationResult } from '../types/validation.js'
import { runPipeline, resolveAndParse } from '../core/engine.js'
import { validate } from '../core/validator.js'
import { diff, detectDrift } from '../core/differ.js'
import { readExistingOutput } from '../core/engine.js'
import { LockManager } from '../lock/manager.js'
import { resolveAdapter } from '../adapters/registry.js'
import { resolveEmitter } from '../emitters/registry.js'
import { createWatcher } from '../watch/watcher.js'
import { createLogger } from '../utils/logger.js'
import { buildDefaultConfig } from '../config/defaults.js'
import { resolveConfig } from '../config/resolve.js'

const logger = createLogger('api')

function buildConfig(overrides?: Partial<LexaflowConfig>): LexaflowConfig {
  return resolveConfig({ ...buildDefaultConfig(), ...overrides })
}

export function createEngine(configOverrides?: Partial<LexaflowConfig>): LexaflowEngine {
  const config = buildConfig(configOverrides)
  const cwd = process.cwd()
  let watcher: ReturnType<typeof createWatcher> | undefined

  return {
    async translate(options?: TranslateOptions): Promise<TranslateResult> {
      const adapter = resolveAdapter(config.adapter, config)
      const emitter = resolveEmitter(config.outputFormat, config.output)
      return runPipeline({ config, adapter, emitter, cwd }, options)
    },

    async validate(): Promise<ValidationResult> {
      const { entries } = resolveAndParse(config, cwd)
      const lockManager = new LockManager(config.lockFile)
      const lock = await lockManager.read()
      return validate(entries, config.validation, Object.keys(lock.entries))
    },

    async status(): Promise<StatusResult> {
      const { entries } = resolveAndParse(config, cwd)
      const emitter = resolveEmitter(config.outputFormat, config.output)
      const lockManager = new LockManager(config.lockFile)
      const lock = await lockManager.read()
      const totalKeys = entries.length
      const namespaces = [...new Set(entries.map(e => e.namespace))]

      const locales = config.targetLocales.map((locale) => {
        const diffResult = diff(entries, lock, [locale], {})
        const missingForLocale = diffResult.missingPerLocale.get(locale) ?? []

        // Read output files and detect drift
        const outputsByLocale = new Map<string, Map<string, string>>()
        const localeOutputs = new Map<string, string>()
        for (const ns of namespaces) {
          const sourceEntries = entries.filter((entry) => entry.namespace === ns)
          const existing = readExistingOutput(
            emitter,
            config.outputDir,
            locale,
            ns,
            sourceEntries,
          )
          for (const [key, value] of existing) {
            localeOutputs.set(key, value)
          }
        }
        outputsByLocale.set(locale, localeOutputs)
        const driftResult = detectDrift(entries, lock, [locale], outputsByLocale)
        const driftedForLocale = driftResult.get(locale) ?? []

        const drifted = driftedForLocale.length
        const translated = diffResult.unchangedKeys.length - missingForLocale.length - drifted
        const missing = diffResult.newKeys.length + missingForLocale.length
        const outdated = diffResult.changedKeys.length
        const coverage = totalKeys > 0 ? Math.round((translated / totalKeys) * 100) : 0

        return { locale, translated, missing, outdated, drifted, coverage }
      })

      return { locales, totalKeys }
    },

    async watch(options?: TranslateOptions): Promise<void> {
      const adapter = resolveAdapter(config.adapter, config)
      const emitter = resolveEmitter(config.outputFormat, config.output)
      watcher = createWatcher({ config, adapter, emitter, cwd, translateOptions: options })
      return watcher.start()
    },

    stopWatch(): void {
      if (watcher) {
        watcher.stop()
        watcher = undefined
      }
    },
  }
}
