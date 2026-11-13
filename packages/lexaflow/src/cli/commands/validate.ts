import { createEngine, createLogger, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import type { GlobalOptions } from '../../options.js'
import { isUserError } from '../user-error.js'

const logger = createLogger('cli')

export async function validateHandler(opts: GlobalOptions): Promise<number> {
  try {
    const config = await loadLexaflowConfig({
      configFile: opts.config,
      requireAiProvider: false,
    })

    const engine = createEngine(config)
    const result = await engine.validate()

    for (const err of result.errors) {
      logger.error(`[${err.rule}] ${err.key}: ${err.message}`)
    }
    for (const warn of result.warnings) {
      logger.warn(`[${warn.rule}] ${warn.key}: ${warn.message}`)
    }

    if (result.isValid) {
      logger.info('Validation passed')
      return 0
    }

    logger.error(`Validation failed: ${result.errors.length} error(s), ${result.warnings.length} warning(s)`)
    return 2
  } catch (error) {
    if (isUserError(error)) {
      logger.error(error.message)
      return 2
    }
    logger.error('Validation failed:', error)
    return 3
  }
}
