import { resolve } from 'node:path'
import { canonicalWriteResource, type WriteControl } from '../lock/coordinator.js'
import { inspectPendingTransaction, recoverPendingTransaction, type RecoveryResult, type TransactionInspection } from '../lock/recovery.js'
import { GroupConfigSchema } from '../types/group-engine.js'

export interface GroupedRecoveryContext {
  config: unknown
  cwd?: string
}

async function projectScope(context: GroupedRecoveryContext) {
  const config = GroupConfigSchema.parse(context.config)
  const cwd = resolve(context.cwd ?? process.cwd())
  const lockFile = await canonicalWriteResource(resolve(cwd, config.lockFile))
  return { anchor: lockFile, projectLockPath: lockFile, resources: [lockFile], projectRoots: [cwd, resolve(cwd, config.outputDir)] }
}

/** Read-only: the interrupted project transaction, if any, and the outcome recovery would choose. */
export async function inspectGroupedRecovery(context: GroupedRecoveryContext): Promise<TransactionInspection | null> {
  return inspectPendingTransaction(await projectScope(context))
}

/** Completes or rolls back an interrupted project transaction from its own journal, independent of the current config scope. */
export async function recoverGroupedTransaction(context: GroupedRecoveryContext, control?: WriteControl): Promise<RecoveryResult> {
  return recoverPendingTransaction({ ...await projectScope(context), ...(control === undefined ? {} : { control }) })
}
