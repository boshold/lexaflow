import { defineNuxtModule, useLogger } from '@nuxt/kit'
import type { NuxtModule } from '@nuxt/schema'
import { createLoadedEngine, loadLexaflowConfigWithSources, ConfigError, GroupEngineError } from '@bosdev/lexaflow-library'
import type { LexaflowEngine, LexaflowConfigInput, LoadedLexaflowConfig, WatchSession } from '@bosdev/lexaflow-library'

export interface NuxtLexaflowOptions extends LexaflowConfigInput {
  watchOnDev?: boolean
  translateOnBuild?: boolean
  /** Config file to load instead of `lexaflow.config.*` in the Nuxt root directory */
  configFile?: string
}

const MAX_MESSAGE = 1500

/** Config errors name fields, files and variables, never values. */
function configError(error: ConfigError, code = 'CONFIG_INVALID'): GroupEngineError {
  const message = `Translation configuration is invalid: ${error.message}`
  return new GroupEngineError({ code, exitCode: 2, message: message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}…` : message })
}

/** Error code and exit code per stop reason: 4 for stops a later build continues, 1 for a fatal stop */
const STOP_FAILURES = {
  quota: ['QUOTA_STOPPED', 4],
  budget: ['BUDGET_STOPPED', 4],
  batch: ['BATCH_STOPPED', 4],
  fatal: ['FATAL_STOPPED', 1],
} as const

const module: NuxtModule<NuxtLexaflowOptions> = defineNuxtModule<NuxtLexaflowOptions>({
  meta: {
    name: '@bosdev/lexaflow-nuxt',
    configKey: 'lexaflow',
    compatibility: { nuxt: '^4.0.0' },
  },
  defaults: {
    watchOnDev: false,
    translateOnBuild: false,
  },
  async setup(options, nuxt) {
    const { watchOnDev, translateOnBuild, configFile, ...inline } = options
    // The same loader as the CLI: lexaflow.config.* and .local in the Nuxt root, inline options on top.
    let loaded: LoadedLexaflowConfig
    let engine: LexaflowEngine
    try {
      loaded = await loadLexaflowConfigWithSources({
        cwd: nuxt.options.rootDir, configFile, overrides: inline,
        defaults: { outputFormat: 'nuxt-i18n' }, requireAiProvider: false,
      })
      engine = createLoadedEngine(loaded)
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error
      throw configError(error)
    }

    if (nuxt.options.dev && watchOnDev) {
      const logger = useLogger('lexaflow')
      let watchSession: WatchSession | undefined
      let startup: Promise<void> | undefined
      let closing: Promise<void> | undefined

      nuxt.hook('ready', async () => {
        if (closing) return
        startup ??= (async () => {
          // Resolve provider and key before watching, so a missing key is reported once at startup, not at the first save.
          try { await loaded.createAdapter?.() }
          catch (error) {
            if (!(error instanceof ConfigError)) throw error
            logger.error(`Translation watcher not started: ${error.message}`)
            return
          }
          if (closing) return
          watchSession = await engine.watch()
          void watchSession.closed.catch(() => {
            logger.error('Translation watcher stopped after an error. Restart the development server to resume watching.')
          })
        })()
        await startup
      })
      nuxt.hook('close', async () => {
        closing ??= (async () => {
          await engine.stopWatch()
          // A failed startup belongs to the ready hook, not shutdown.
          await startup?.catch(() => {})
          await watchSession?.stop()
        })()
        await closing
      })
    }

    if (!nuxt.options.dev) {
      nuxt.hook('build:before', async () => {
        const validation = await engine.validate().catch((error: unknown) => {
          if (!(error instanceof ConfigError)) throw error
          throw configError(error)
        })
        if (!validation.isValid) {
          const issue = validation.errors[0]
          const code = issue?.rule === 'CONFIG_INVALID' ? 'CONFIG_INVALID'
            : issue?.rule.startsWith('SOURCE_') ? 'SOURCE_INVALID'
              : issue?.rule === 'OUTPUT_INVALID' ? 'OUTPUT_INVALID' : 'QA_FINDINGS'
          const rule = issue && /^[A-Z][A-Z0-9_]{0,127}$/.test(issue.rule) ? ` (${issue.rule})` : ''
          throw new GroupEngineError({ code, exitCode: code === 'QA_FINDINGS' ? 1 : 2,
            message: `Translation configuration, source or present output failed validation${rule}.`,
            ...(issue ? { file: issue.file, key: issue.key } : {}) })
        }
        if (!translateOnBuild) return
        const result = await engine.translate().catch((error: unknown) => {
          if (!(error instanceof ConfigError)) throw error
          throw configError(error, 'PROVIDER_NOT_READY')
        })
        const fail = (code: string, exitCode: number) => {
          throw new GroupEngineError({ code, exitCode, message: 'Opted-in build translation did not complete successfully.' })
        }
        if (result.cancelled) fail('CANCELLED', 130)
        if (result.deadlineExceeded) fail('DEADLINE_EXCEEDED', 1)
        if (result.stopped) {
          const [code, exitCode] = STOP_FAILURES[result.stopped.reason]
          fail(code, exitCode)
        }
        const errors = result.diagnostics.filter(diagnostic => diagnostic.severity === 'error')
        if (errors.some(diagnostic => ['AI_SDK_MISSING', 'AI_CLI_MISSING', 'AI_NOT_LOGGED_IN'].includes(diagnostic.code))) fail('PROVIDER_NOT_READY', 2)
        const changed = errors.find(diagnostic => ['SOURCE_CHANGED', 'OUTPUT_CHANGED', 'CONCURRENT_MODIFICATION'].includes(diagnostic.code))
        if (changed) fail(changed.code, 1)
        if (errors.length > 0) fail('QA_FINDINGS', 1)
        if (result.failed > 0 || result.errors.length > 0) fail('PROVIDER_ERROR', 1)
        if (result.pending > 0) fail('TRANSLATIONS_PENDING', 1)
        if (result.outdatedProtected) useLogger('lexaflow').warn(`${result.outdatedProtected} outdated hand-written value(s) kept; update them by hand or adopt them.`)
      })
    }
  },
})

export default module
