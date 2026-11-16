import { createEngine, createLogger, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import type { GlobalOptions } from '../../options.js'
import { isUserError } from '../user-error.js'

const logger = createLogger('cli')

export interface StatusCliOptions extends GlobalOptions {
  json?: boolean
  locales?: string
}

export async function statusHandler(opts: StatusCliOptions): Promise<number> {
  try {
    const config = await loadLexaflowConfig({
      configFile: opts.config,
      requireAiProvider: false,
    })

    const engine = createEngine(config)
    const locales = opts.locales?.split(',').map(locale => locale.trim()).filter(Boolean)
    const result = await engine.status(locales ? { locales } : undefined)

    if (opts.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      return 0
    }

    logger.info(`Total keys: ${result.totalKeys}`)
    logger.info('')

    if (result.locales.length === 0) {
      logger.info('No target locales configured.')
      return 0
    }

    const header = 'Locale     Translated  Missing  Outdated  Drifted  Coverage'
    const separator = '─'.repeat(header.length)
    logger.info(header)
    logger.info(separator)

    for (const loc of result.locales) {
      const line = [
        loc.locale.padEnd(10),
        String(loc.translated).padStart(10),
        String(loc.missing).padStart(8),
        String(loc.outdated).padStart(9),
        String(loc.drifted).padStart(8),
        `${loc.coverage}%`.padStart(9),
        ...(loc.handWritten ? ['  hand-written'] : []),
      ].join(' ')
      logger.info(line)
    }

    return 0
  } catch (error) {
    if (isUserError(error)) {
      logger.error(error.message)
      return 2
    }
    logger.error('Status check failed:', error)
    return 3
  }
}
