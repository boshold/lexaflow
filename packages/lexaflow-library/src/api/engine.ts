import { readFileSync } from 'node:fs'
import { basename, extname, resolve } from 'node:path'
import type { LexaflowConfig } from '../types/config.js'
import type { LexaflowEngine, TranslateOptions, TranslateResult, StatusResult } from '../types/engine.js'
import type { ValidationResult } from '../types/validation.js'
import type { TranslationEntry } from '../types/entry.js'
import { runPipeline } from '../core/engine.js'
import { parseSourceFile } from '../parsers/detect.js'
import { normalizeSource } from '../core/normalizer.js'
import { resolveContexts } from '../core/context-resolver.js'
import { validate } from '../core/validator.js'
import { diff } from '../core/differ.js'
import { LogManager } from '../log/manager.js'
import { resolveAdapter } from '../adapters/registry.js'
import { resolveEmitter } from '../emitters/registry.js'
import { resolveSourceFiles } from '../utils/glob.js'
import { createWatcher } from '../watch/watcher.js'
import { createLogger } from '../utils/logger.js'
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
} from '../config/defaults.js'

const logger = createLogger('api')

function buildConfig(overrides?: Partial<LexaflowConfig>): LexaflowConfig {
  return {
    sourceLocale: DEFAULT_SOURCE_LOCALE,
    targetLocales: [],
    sourceFiles: [],
    outputFormat: 'vue-i18n',
    outputDir: DEFAULT_OUTPUT_DIR,
    logFile: DEFAULT_LOG_FILE,
    interpolation: { ...DEFAULT_INTERPOLATION },
    contextSeparator: DEFAULT_CONTEXT_SEPARATOR,
    output: { ...DEFAULT_OUTPUT },
    watch: { ...DEFAULT_WATCH },
    translation: { ...DEFAULT_TRANSLATION },
    validation: { ...DEFAULT_VALIDATION },
    adapter: 'deepl',
    ...overrides,
  }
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
      const entries = resolveAndParse(config, cwd)
      return validate(entries, config.validation)
    },

    async status(): Promise<StatusResult> {
      const entries = resolveAndParse(config, cwd)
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

function resolveAndParse(config: LexaflowConfig, cwd: string): TranslationEntry[] {
  const sourceFiles = resolveSourceFiles(config.sourceFiles, cwd)
  const allEntries: TranslationEntry[] = []

  for (const filePath of sourceFiles) {
    const content = readFileSync(filePath, 'utf-8')
    const namespace = basename(filePath, extname(filePath))
    const parsed = parseSourceFile(filePath, content)
    let entries = normalizeSource(parsed, namespace)
    entries = resolveContexts(entries, parsed, { contextSeparator: config.contextSeparator })
    allEntries.push(...entries)
  }

  return allEntries
}
