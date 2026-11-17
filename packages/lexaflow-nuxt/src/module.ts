import { defineNuxtModule, useLogger } from '@nuxt/kit'
import type { NuxtModule } from '@nuxt/schema'
import { createEngine, ConfigError, GroupEngineError } from '@bosdev/lexaflow-library'
import type { LexaflowConfig, WatchSession } from '@bosdev/lexaflow-library'

export interface NuxtLexaflowOptions extends Partial<LexaflowConfig> {
  watchOnDev?: boolean
  translateOnBuild?: boolean
}

const module: NuxtModule<NuxtLexaflowOptions> = defineNuxtModule<NuxtLexaflowOptions>({
  meta: {
    name: '@bosdev/lexaflow-nuxt',
    configKey: 'lexaflow',
  },
  defaults: {
    watchOnDev: false,
    translateOnBuild: false,
  },
  async setup(options, nuxt) {
    const { watchOnDev, translateOnBuild, ...configOverrides } = options
    const engine = (() => {
      try { return createEngine(configOverrides, { cwd: nuxt.options.rootDir }) }
      catch (error) {
        if (!(error instanceof ConfigError)) throw error
        throw new GroupEngineError({ code: 'CONFIG_INVALID', exitCode: 2, message: 'Translation configuration is invalid.' })
      }
    })()

    if (nuxt.options.dev && watchOnDev) {
      const logger = useLogger('lexaflow')
      let watchSession: WatchSession | undefined
      let startup: Promise<void> | undefined
      let closing: Promise<void> | undefined

      nuxt.hook('ready', async () => {
        if (closing) return
        startup ??= (async () => {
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
          throw new GroupEngineError({ code: 'CONFIG_INVALID', exitCode: 2, message: 'Translation configuration is invalid.' })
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
          throw new GroupEngineError({ code: 'PROVIDER_NOT_READY', exitCode: 2, message: 'The selected translation provider is not ready.' })
        })
        const fail = (code: string, exitCode: number) => {
          throw new GroupEngineError({ code, exitCode, message: 'Opted-in build translation did not complete successfully.' })
        }
        if (result.cancelled) fail('CANCELLED', 130)
        if (result.deadlineExceeded) fail('DEADLINE_EXCEEDED', 3)
        if (result.stopped) fail(result.stopped.reason === 'budget' ? 'BUDGET_STOPPED' : 'QUOTA_STOPPED', 4)
        const errors = result.diagnostics.filter(diagnostic => diagnostic.severity === 'error')
        if (errors.some(diagnostic => ['AI_SDK_MISSING', 'AI_CLI_MISSING', 'AI_NOT_LOGGED_IN'].includes(diagnostic.code))) fail('PROVIDER_NOT_READY', 2)
        const changed = errors.find(diagnostic => ['SOURCE_CHANGED', 'OUTPUT_CHANGED', 'CONCURRENT_MODIFICATION'].includes(diagnostic.code))
        if (changed) fail(changed.code, 3)
        if (errors.length > 0) fail('QA_FINDINGS', 3)
        if (result.failed > 0 || result.errors.length > 0) fail('PROVIDER_ERROR', 3)
        if (result.pending > 0) fail('TRANSLATIONS_PENDING', 3)
      })
    }
  },
})

export default module
