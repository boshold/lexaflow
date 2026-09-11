import { watch as chokidarWatch, type FSWatcher } from 'chokidar'
import type { LexaflowConfig } from '../types/config.js'
import type { TranslationAdapter } from '../types/adapter.js'
import type { OutputEmitter } from '../types/emitter.js'
import type { TranslateOptions } from '../types/engine.js'
import { runPipeline, type EngineContext } from '../core/engine.js'
import { createDebounce } from './debounce.js'
import { createLogger } from '../utils/logger.js'
import { isExcludedPath, isSourceFile, resolveWatchRoots } from '../utils/glob.js'

const logger = createLogger('watch')

export interface WatcherOptions {
  config: LexaflowConfig
  adapter: TranslationAdapter
  emitter: OutputEmitter
  cwd: string
  translateOptions?: TranslateOptions
}

export function createWatcher(options: WatcherOptions): { start: () => Promise<void>; stop: () => void } {
  const { config, adapter, emitter, cwd, translateOptions } = options
  let fsWatcher: FSWatcher | undefined
  let resolveStop: (() => void) | undefined

  const debounce = createDebounce(config.watch.debounce)

  function handleChange(): void {
    debounce(async () => {
      try {
        const ctx: EngineContext = { config, adapter, emitter, cwd }
        const result = await runPipeline(ctx, translateOptions)
        const usage = result.usage?.total
        const usageSummary = usage
          ? `, usage ${usage.requests} requests, ${usage.inputTokens} input / ${usage.outputTokens} output tokens`
          : ''
        const summary = `Translated ${result.translated}, skipped ${result.skipped}, failed ${result.failed}${usageSummary}`
        if (result.stopped) {
          logger.warn(`Stopped (${result.stopped.reason}), ${result.pending} pending: ${result.stopped.message}${usageSummary}`)
        } else {
          logger.info(summary)
        }
      } catch (error) {
        logger.error('Pipeline error during watch:', error)
      }
    })
  }

  // chokidar emits paths relative to `cwd`
  function handleFileEvent(action: string, path: string): void {
    if (!isSourceFile(path, config.sourceFiles)) return
    logger.info(`File ${action}: ${path}`)
    handleChange()
  }

  function stop(): void {
    if (fsWatcher) {
      fsWatcher.close()
      fsWatcher = undefined
    }
    if (resolveStop) {
      resolveStop()
      resolveStop = undefined
    }
    logger.info('Watcher stopped')
  }

  function onSignal(): void {
    logger.info('Received shutdown signal')
    stop()
  }

  return {
    async start(): Promise<void> {
      // chokidar 4+ has no glob support, so watch the glob bases and filter events
      fsWatcher = chokidarWatch(resolveWatchRoots(config.sourceFiles, cwd), {
        ignoreInitial: true,
        cwd,
        ignored: (path) => isExcludedPath(path, cwd),
      })

      fsWatcher.on('change', (path) => handleFileEvent('changed', path))
      fsWatcher.on('add', (path) => handleFileEvent('added', path))
      fsWatcher.on('unlink', (path) => handleFileEvent('removed', path))
      fsWatcher.on('error', (error) => {
        logger.error('Watcher error:', error)
      })

      process.on('SIGINT', onSignal)
      process.on('SIGTERM', onSignal)

      logger.info('Watching for changes...')

      await new Promise<void>((r) => {
        resolveStop = r
      })

      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    },

    stop,
  }
}
