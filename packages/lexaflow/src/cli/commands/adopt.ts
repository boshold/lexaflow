import { createEngine, createLogger, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import type { GlobalOptions } from '../../options.js'
import { isUserError } from '../user-error.js'

const logger = createLogger('cli')

export interface AdoptCliOptions extends GlobalOptions {
  locales?: string
  resetLock?: boolean
}

export async function adoptHandler(opts: AdoptCliOptions): Promise<number> {
  try {
    const locales = (opts.locales ?? '').split(',').map(locale => locale.trim()).filter(Boolean)
    if (locales.length === 0) {
      logger.error('Required: --locales <list>')
      return 2
    }

    const config = await loadLexaflowConfig({
      configFile: opts.config,
      requireAiProvider: false,
    })

    const engine = createEngine(config)
    const result = await engine.adopt({ locales, dry: opts.dry, ...(opts.resetLock ? { resetLock: true } : {}) })

    for (const loc of result.locales) {
      const handEdited = loc.handEdited > 0 ? ` (${loc.handEdited} hand edit(s), kept by translate --force)` : ''
      logger.log(`${loc.locale}: ${loc.adopted} adopted${handEdited}, ${loc.unchanged} unchanged, ${loc.missing} missing`)
    }
    if (result.cleared > 0) {
      logger.log(`${result.cleared} target(s) of other locales reset because the source changed`)
    }
    if (opts.dry) logger.log('Dry run: lock not written')

    return 0
  } catch (error) {
    if (isUserError(error)) {
      logger.error(error.message)
      return 2
    }
    logger.error('Adopt failed:', error)
    return 3
  }
}
