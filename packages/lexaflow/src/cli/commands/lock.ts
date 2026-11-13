import { createEngine, createLogger, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import type { GlobalOptions } from '../../options.js'
import { isUserError } from '../user-error.js'

const logger = createLogger('cli')

export interface LockMergeCliOptions extends GlobalOptions {
  sources: string[]
}

export function parseLockSource(arg: string): { file: string; namespace: string } | undefined {
  const separator = arg.lastIndexOf('=')
  if (separator <= 0) return undefined
  return { file: arg.slice(0, separator), namespace: arg.slice(separator + 1) }
}

export async function lockMergeHandler(opts: LockMergeCliOptions): Promise<number> {
  try {
    const sources = []
    for (const arg of opts.sources) {
      const source = parseLockSource(arg)
      if (!source) {
        logger.error(`Invalid source "${arg}": expected <lock file>=<namespace> (empty namespace for the root, e.g. "old.lock.json=")`)
        return 2
      }
      sources.push(source)
    }
    if (sources.length === 0) {
      logger.error('Required: at least one <lock file>=<namespace>')
      return 2
    }

    const config = await loadLexaflowConfig({
      configFile: opts.config,
      requireAiProvider: false,
    })
    const result = await createEngine(config).mergeLocks({ sources, dry: opts.dry })

    logger.log(`${result.added} entries added, ${result.unchanged} unchanged, ${result.conflicts.length} conflicting`)
    for (const id of result.conflicts) {
      logger.warn(`Kept existing entry for ${id}; the merged lock has a different one`)
    }
    if (opts.dry) logger.log('Dry run: lock not written')
    return 0
  } catch (error) {
    if (isUserError(error)) {
      logger.error(error.message)
      return 2
    }
    logger.error('Lock merge failed:', error)
    return 3
  }
}
