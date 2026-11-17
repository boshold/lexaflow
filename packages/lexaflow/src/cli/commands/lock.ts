import { createLogger, loadLexaflowConfigWithSources, mergeGroupedGitArtifacts } from '@bosdev/lexaflow-library'
import { setupLockMergeDriver } from '../lock-merge-driver.js'
import { ensureTransactionIgnored } from '../transaction-ignore.js'
import { createRuntimeHandlers } from '../grouped-runtime.js'
import type { GlobalOptions } from '../../options.js'
import { isUserError } from '../user-error.js'

const logger = createLogger('cli')
export interface LockMergeCliOptions extends GlobalOptions { sources: string[] }
export interface LockSetupGitCliOptions extends GlobalOptions { command?: string }

export function parseLockSource(arg: string): { file: string; namespace: string } | undefined {
  const separator = arg.lastIndexOf('=')
  return separator <= 0 ? undefined : { file: arg.slice(0, separator), namespace: arg.slice(separator + 1) }
}

export async function lockMergeHandler(opts: LockMergeCliOptions): Promise<number> {
  return createRuntimeHandlers({ json: opts.json }).merge(opts)
}

export async function lockMergeDriverHandler(base: string, ours: string, theirs: string): Promise<number> {
  const result = await mergeGroupedGitArtifacts({ base, ours, theirs, cwd: process.cwd() })
  for (const diagnostic of result.diagnostics) logger.warn(`${diagnostic.code}: ${diagnostic.message}`)
  return result.exitCode
}

export async function lockSetupGitHandler(opts: LockSetupGitCliOptions): Promise<number> {
  try {
    const loaded = await loadLexaflowConfigWithSources({ configFile: opts.config, requireAiProvider: false })
    const setup = setupLockMergeDriver(loaded.cwd, loaded.config.lockFile, opts.command)
    if (!setup) { logger.error('Not inside a git repository'); return 2 }
    ensureTransactionIgnored(loaded.cwd)
    logger.log(`${setup.attributesAdded ? 'Added' : 'Kept'} "${setup.pattern} merge=lexaflow" in .gitattributes; registered the lexaflow merge driver in the local git config`)
    return 0
  } catch (error) {
    if (isUserError(error)) { logger.error(error.message); return 2 }
    logger.error('Lock setup failed')
    return 3
  }
}
