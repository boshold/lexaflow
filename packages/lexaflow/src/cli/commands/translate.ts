import { createEngine, createLogger, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import type { TranslateCliOptions } from '../../options.js'
import { toTranslateOptions } from '../../options.js'

const logger = createLogger('cli')

export async function translateHandler(opts: TranslateCliOptions): Promise<number> {
  try {
    const config = await loadLexaflowConfig({
      configFile: opts.config,
      overrides: opts.provider ? { adapter: opts.provider } : undefined,
    })

    const engine = createEngine(config)
    const translateOptions = toTranslateOptions(opts)

    if (opts.watch) {
      await engine.watch(translateOptions)
      return 0
    }

    const result = await engine.translate(translateOptions)

    if (result.errors.length > 0) {
      for (const err of result.errors) {
        logger.error(`[${err.locale}] ${err.key}: ${err.error}`)
      }
    }

    const parts = [`${result.translated} translated`, `${result.skipped} skipped`, `${result.failed} failed`]
    if (result.pending > 0) parts.splice(1, 0, `${result.pending} pending`)
    logger.info(`Done: ${parts.join(', ')} (${result.duration}ms)`)

    if (result.failed > 0) return 3
    if (opts.ci && result.errors.length > 0) return 1
    return 0
  } catch (error) {
    if (error instanceof Error && error.message.includes('Invalid lexaflow config')) {
      logger.error(error.message)
      return 2
    }
    logger.error('Translation failed:', error)
    return 3
  }
}
