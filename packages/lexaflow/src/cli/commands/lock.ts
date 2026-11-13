import { readFileSync, writeFileSync } from 'node:fs'
import { createEngine, createLogger, loadLexaflowConfig, mergeLockVersions, parseLock, serializeLock } from '@bosdev/lexaflow-library'
import { setupLockMergeDriver } from '../lock-merge-driver.js'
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

/**
 * git merge driver (`%O %A %B`): merges the lock files per entry and writes the result to `ours`.
 * Exit 1 marks the file as conflicted when an entry was changed differently on both sides.
 */
export function lockMergeDriverHandler(base: string, ours: string, theirs: string): number {
  try {
    // Empty %O: both branches created the lock
    const read = (path: string) => {
      const raw = readFileSync(path, 'utf8')
      return raw.trim() === '' ? { version: 5 as const, entries: {} } : parseLock(raw, path).lock
    }
    const result = mergeLockVersions(read(base), read(ours), read(theirs))
    writeFileSync(ours, serializeLock(result.lock))
    for (const id of result.conflicts) logger.warn(`Lock entry changed on both sides, kept ours: ${id}`)
    return result.conflicts.length > 0 ? 1 : 0
  }
  catch (error) {
    logger.error('Lock merge driver failed:', error instanceof Error ? error.message : error)
    return 2
  }
}

export interface LockSetupGitCliOptions extends GlobalOptions {
  command?: string
}

export async function lockSetupGitHandler(opts: LockSetupGitCliOptions): Promise<number> {
  try {
    const config = await loadLexaflowConfig({ configFile: opts.config, requireAiProvider: false })
    const setup = setupLockMergeDriver(process.cwd(), config.lockFile, opts.command)
    if (!setup) {
      logger.error('Not inside a git repository')
      return 2
    }
    logger.log(`${setup.attributesAdded ? 'Added' : 'Kept'} "${setup.pattern} merge=lexaflow" in .gitattributes; registered the lexaflow merge driver in the local git config`)
    return 0
  }
  catch (error) {
    if (isUserError(error)) {
      logger.error(error.message)
      return 2
    }
    logger.error('Lock setup failed:', error)
    return 3
  }
}
