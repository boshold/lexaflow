import { watch as chokidarWatch, type FSWatcher } from 'chokidar'
import { resolve } from 'node:path'
import type { LexaflowConfig } from '../types/config.js'
import type { TranslationAdapter } from '../types/adapter.js'
import type { OutputEmitter } from '../types/emitter.js'
import { runPipeline, type EngineContext } from '../core/engine.js'
import { createDebounce } from './debounce.js'
import { createLogger } from '../utils/logger.js'

const logger = createLogger('watch')

export interface WatcherOptions {
  config: LexaflowConfig
  adapter: TranslationAdapter
  emitter: OutputEmitter
  cwd: string
}

export function createWatcher(options: WatcherOptions): { start: () => Promise<void>; stop: () => void } {
  const { config, adapter, emitter, cwd } = options
  let fsWatcher: FSWatcher | undefined
  let resolveStop: (() => void) | undefined

  const debounce = createDebounce(config.watch.debounce)

  function handleChange(): void {
    debounce(async () => {
      try {
        const ctx: EngineContext = { config, adapter, emitter, cwd }
        const result = await runPipeline(ctx)
        logger.info(`Translated ${result.translated}, skipped ${result.skipped}, failed ${result.failed}`)
      } catch (error) {
        logger.error('Pipeline error during watch:', error)
      }
    })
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
      const patterns = config.sourceFiles.map((p) => resolve(cwd, p))
      fsWatcher = chokidarWatch(patterns, {
        ignoreInitial: true,
        cwd,
      })

      fsWatcher.on('change', (path) => {
        logger.info(`File changed: ${path}`)
        handleChange()
      })
      fsWatcher.on('add', (path) => {
        logger.info(`File added: ${path}`)
        handleChange()
      })
      fsWatcher.on('unlink', (path) => {
        logger.info(`File removed: ${path}`)
        handleChange()
      })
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
