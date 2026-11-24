import { clearProviderReceipt, hasProviderReceipt } from './provider-receipt.js'
import { resolve } from 'node:path'
import { canonicalWriteResource, withWriteResources, type WriteControl } from '../lock/coordinator.js'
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

export async function inspectGroupedProviderCost(context: GroupedRecoveryContext): Promise<boolean> {
  return hasProviderReceipt((await projectScope(context)).anchor)
}

export interface GroupedRecoveryResult extends RecoveryResult {
  providerCost?: 'unknown' | 'acknowledged'
}

/** Completes or rolls back an interrupted project transaction from its own journal, independent of the current config scope. */
export async function recoverGroupedTransaction(context: GroupedRecoveryContext, control?: WriteControl & { acknowledgeProviderCost?: boolean }): Promise<GroupedRecoveryResult> {
  const scope = await projectScope(context)
  const pending = await inspectPendingTransaction(scope)
  const resources = [...new Set([...scope.resources, ...(pending?.resources.map(entry => entry.resource.path) ?? [])])]
  return withWriteResources(resources, async lease => {
    const result = await recoverPendingTransaction({ ...scope, resources, lease })
    if (!await hasProviderReceipt(scope.anchor)) return result
    if (!control?.acknowledgeProviderCost) return { ...result, providerCost: 'unknown' }
    await clearProviderReceipt(scope.anchor)
    return { ...result, providerCost: 'acknowledged' }
  }, control)
}
