import type { LexaflowConfig } from '../types/config.js'
import type { LexaflowEngine, TranslateOptions, TranslateResult, StatusResult } from '../types/engine.js'
import type { ValidationResult } from '../types/validation.js'
import { runPipeline, resolveAndParse } from '../core/engine.js'
import { validate } from '../core/validator.js'
import { diff } from '../core/differ.js'
import { LogManager } from '../log/manager.js'
import { resolveAdapter } from '../adapters/registry.js'
import { resolveEmitter } from '../emitters/registry.js'
import { createWatcher } from '../watch/watcher.js'
import { createLogger } from '../utils/logger.js'
import { buildDefaultConfig } from '../config/defaults.js'

const logger = createLogger('api')

function buildConfig(overrides?: Partial<LexaflowConfig>): LexaflowConfig {
  return { ...buildDefaultConfig(), ...overrides }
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
      const logManager = new LogManager(config.logFile)
      const log = await logManager.read()
      return validate(entries, config.validation, Object.keys(log.entries))
    },

    async status(): Promise<StatusResult> {
      const { entries } = resolveAndParse(config, cwd)
      const logManager = new LogManager(config.logFile)
      const log = await logManager.read()
      const totalKeys = entries.length

      const locales = config.targetLocales.map((locale) => {
        const diffResult = diff(entries, log, [locale], {})
        const translated = diffResult.unchangedKeys.length
        const missing = diffResult.newKeys.length
        const outdated = diffResult.changedKeys.length
        const coverage = totalKeys > 0 ? Math.round((translated / totalKeys) * 100) : 0

        return { locale, translated, missing, outdated, coverage }
      })

      return { locales, totalKeys }
    },

    async watch(): Promise<void> {
      const adapter = resolveAdapter(config.adapter, config)
      const emitter = resolveEmitter(config.outputFormat, config.output)
      watcher = createWatcher({ config, adapter, emitter, cwd })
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
