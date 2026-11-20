import { promises as fs } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { GroupEngineError } from '../api/group-engine.js'
import { readSourceSnapshot } from '../core/output-snapshot.js'
import type { MergeLocksOptions } from '../types/engine.js'
import type { GroupDiagnostic, GroupEngineServices, GroupMergeLocksResult } from '../types/group-engine.js'
import { canonicalWriteResource, withWriteResources, WriteResourceError, type WriteLease } from './coordinator.js'
import { mergeGroupLocks } from './group-merge.js'
import { mergeGroupLockVersions } from './group-three-way.js'
import { recoverPendingTransaction, RecoveryConflictError } from './recovery.js'
import { commitGroupTransaction, isReservedTransactionResource, transactionJournalPath, TransactionError, type GroupTransactionPlan, type TransactionSnapshot } from './transaction.js'
import { emptyGroupLock, parseGroupLock } from './v8-codec.js'
import { GroupLockError } from './v8-errors.js'
import type { GroupLock } from './v8-schema.js'

export interface GroupedMergeContext {
  lockFile: string
  cwd?: string
  transactionBarrier?: GroupTransactionPlan['barrier']
}
export interface GroupedGitMergeOptions {
  base: string
  ours: string
  theirs: string
  cwd?: string
}
export interface GroupedGitMergeResult {
  exitCode: 0 | 1 | 2
  conflicts: string[]
  written: boolean
  diagnostics: GroupDiagnostic[]
}
const FileSchema = z.string().min(1).refine(value => value.trim().length > 0)
const OptionsSchema = z.strictObject({
  sources: z.array(z.strictObject({ file: FileSchema, namespace: z.string() })).min(1),
  dry: z.boolean().optional(),
})
const GitOptionsSchema = z.strictObject({ base: FileSchema, ours: FileSchema, theirs: FileSchema, cwd: FileSchema.optional() })
function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}
async function lockSnapshot(file: string) {
  try { return await readSourceSnapshot(file) }
  catch (error) { if (missing(error)) return null; throw error }
}
function safeError(error: unknown, file: string): GroupEngineError {
  if (error instanceof GroupEngineError) return error
  if (error instanceof GroupLockError) return new GroupEngineError({ code: error.code, file, exitCode: 2,
    message: 'Merge requires supported grouped v8 locks. Back up and explicitly rebuild/adopt invalid or legacy locks; also check revision limits.' })
  if (error instanceof TransactionError || error instanceof RecoveryConflictError || error instanceof WriteResourceError) {
    return new GroupEngineError({ code: error.code, file, exitCode: 1, message: 'Lock merge refused; original snapshots or local recovery evidence require attention' })
  }
  return new GroupEngineError({ code: 'READ_FAILED', file, exitCode: 1, message: 'Unable to read or persist lock merge files' })
}
function recoveryDiagnostic(file: string): GroupDiagnostic {
  return { code: 'RECOVERY_REQUIRED', file, severity: 'error', message: 'Lock merge persistence requires local recovery' }
}
async function aliases(paths: readonly string[], canonical: readonly string[]): Promise<void> {
  const current = await Promise.all(paths.map(canonicalWriteResource))
  if (current.some((file, index) => file !== canonical[index])) {
    throw new TransactionError('SOURCE_CHANGED', paths[0] ?? '', 'A merge resource alias changed')
  }
}
async function mergePaths(paths: readonly string[]): Promise<string[]> {
  const canonical = await Promise.all(paths.map(canonicalWriteResource))
  if ([...paths, ...canonical].some(isReservedTransactionResource)) {
    throw new GroupEngineError({ code: 'INVALID_OPTIONS', exitCode: 2, message: 'Merge paths cannot use reserved transaction artifacts' })
  }
  const stats = await Promise.all(canonical.map(async file => {
    try { return await fs.stat(file) }
    catch (error) { if (missing(error)) return null; throw error }
  }))
  if (stats.some(stat => stat !== null && !stat.isFile())) {
    throw new GroupEngineError({ code: 'INVALID_OPTIONS', exitCode: 2, message: 'Merge paths must be regular files' })
  }
  const destination = stats[0]
  if (canonical.slice(1).includes(canonical[0]!) || destination !== null && destination !== undefined
    && stats.slice(1).some(stat => stat !== null && stat.dev === destination.dev && stat.ino === destination.ino)) {
    throw new GroupEngineError({ code: 'INVALID_OPTIONS', exitCode: 2, message: 'Merge inputs cannot alias the destination' })
  }
  return canonical
}
interface Persistence {
  destination: string
  before: TransactionSnapshot
  revision: number
  lock: GroupLock
  sources: readonly TransactionSnapshot[]
  lease: WriteLease
  barrier?: GroupTransactionPlan['barrier']
  assertAliases(): Promise<void>
}
async function persistMerge(plan: Persistence): Promise<{ written: boolean; diagnostics: GroupDiagnostic[] }> {
  let written = false
  try {
    const receipt = await commitGroupTransaction({
      locale: null, sources: plan.sources, outputs: [], lease: plan.lease,
      project: { snapshot: plan.before, expectedRevision: plan.revision, mergeLock: plan.lock },
      onCommitted: receipt => { written = receipt.changed },
      barrier: async (point, journal) => {
        await plan.barrier?.(point, journal)
        await plan.assertAliases()
      },
    })
    return { written: receipt.changed, diagnostics: [] }
  } catch (error) {
    if (written || await lockSnapshot(transactionJournalPath(plan.destination)) !== null) {
      return { written, diagnostics: [recoveryDiagnostic(plan.destination)] }
    }
    if (error instanceof TransactionError || error instanceof RecoveryConflictError || error instanceof WriteResourceError || error instanceof GroupEngineError || error instanceof GroupLockError) throw error
    throw new GroupEngineError({ code: 'WRITE_FAILED', file: plan.destination, exitCode: 1, message: 'Unable to persist merged lock state' })
  }
}

export function createGroupedMergeService(context: GroupedMergeContext): GroupEngineServices['mergeLocks'] {
  return options => mergeGroupedLocks(context, options)
}

export async function mergeGroupedLocks(context: GroupedMergeContext, input: MergeLocksOptions): Promise<GroupMergeLocksResult> {
  const cwd = resolve(context.cwd ?? process.cwd())
  const lockFile = FileSchema.safeParse(context.lockFile)
  if (!lockFile.success) throw new GroupEngineError({ code: 'INVALID_OPTIONS', exitCode: 2, message: 'Lock merge requires a destination lock path' })
  const destination = resolve(cwd, lockFile.data)
  let completed: GroupMergeLocksResult | undefined
  try {
    const options = OptionsSchema.safeParse(input)
    if (!options.success) throw new GroupEngineError({ code: 'INVALID_OPTIONS', exitCode: 2, message: 'Lock merge requires file and namespace sources' })
    const paths = [destination, ...options.data.sources.map(source => resolve(cwd, source.file))]
    const canonical = await mergePaths(paths)
    const target = canonical[0]!
    let plannedSources: readonly TransactionSnapshot[] = []
    const run = async (lease?: WriteLease): Promise<GroupMergeLocksResult> => {
      await aliases(paths, canonical)
      if (lease) await recoverPendingTransaction({ anchor: target, projectLockPath: target, resources: [target], projectRoots: [cwd], lease })
      const [before, sources] = await Promise.all([lockSnapshot(target), Promise.all(canonical.slice(1).map(file => readSourceSnapshot(file)))])
      plannedSources = sources
      const current = before === null ? emptyGroupLock() : parseGroupLock(before.content, target)
      const merged = mergeGroupLocks(current, sources.map((source, index) => ({
        lock: parseGroupLock(source.content, source.file), namespace: options.data.sources[index]!.namespace,
      })))
      completed = { added: merged.added, unchanged: merged.unchanged, conflicts: merged.conflicts, written: false }
      if (lease) {
        const persisted = await persistMerge({ destination: target, before: { file: target, hash: before?.hash ?? null },
          revision: current.revision, lock: merged.lock, sources, lease, barrier: context.transactionBarrier,
          assertAliases: () => aliases(paths, canonical) })
        completed.written = persisted.written
        if (persisted.diagnostics.length) completed.diagnostics = persisted.diagnostics
      }
      return completed
    }
    if (!options.data.dry) return await withWriteResources([target], run)
    for (let attempt = 0; attempt < 3; attempt++) {
      const journal = await lockSnapshot(transactionJournalPath(target))
      const before = await lockSnapshot(target)
      plannedSources = []
      let result: GroupMergeLocksResult | undefined
      let failure: { error: unknown } | undefined
      try { result = await run() }
      catch (error) { failure = { error } }
      const [after, pending] = await Promise.all([lockSnapshot(target), lockSnapshot(transactionJournalPath(target))])
      const currentSources = await Promise.all(plannedSources.map(source => lockSnapshot(source.file)))
      await aliases(paths, canonical)
      if (before?.hash !== after?.hash || journal?.hash !== pending?.hash
        || currentSources.some((source, index) => source?.hash !== plannedSources[index]?.hash)) continue
      if (pending !== null) throw new GroupEngineError({ code: 'RECOVERY_REQUIRED', exitCode: 1, file: target, message: 'Pending lock transaction requires a mutating command for local recovery' })
      if (failure) throw failure.error
      if (result) return result
    }
    throw new GroupEngineError({ code: 'CONCURRENT_MODIFICATION', exitCode: 1, file: target, message: 'Lock state changed during read-only merge planning' })
  } catch (error) {
    if (completed?.written) return { ...completed, diagnostics: [recoveryDiagnostic(destination)] }
    throw safeError(error, destination)
  }
}

/** Git artifact merge without ambient project configuration or providers. */
export async function mergeGroupedGitArtifacts(input: GroupedGitMergeOptions, context: Pick<GroupedMergeContext, 'transactionBarrier'> = {}): Promise<GroupedGitMergeResult> {
  let completed: GroupedGitMergeResult | undefined
  let destination = ''
  try {
    const options = GitOptionsSchema.safeParse(input)
    if (!options.success) throw new GroupEngineError({ code: 'INVALID_OPTIONS', exitCode: 2, message: 'Git merge requires base, ours and theirs paths' })
    const cwd = resolve(options.data.cwd ?? process.cwd())
    const paths = [options.data.ours, options.data.base, options.data.theirs].map(file => resolve(cwd, file))
    const canonical = await mergePaths(paths)
    destination = canonical[0]!
    return await withWriteResources([destination], async lease => {
      await aliases(paths, canonical)
      await recoverPendingTransaction({ anchor: destination, projectLockPath: destination, resources: [destination], projectRoots: [cwd], lease })
      const [ours, base, theirs] = await Promise.all(canonical.map(file => readSourceSnapshot(file)))
      if (!ours || !base || !theirs) throw new Error('Missing Git artifact')
      const current = parseGroupLock(ours.content, ours.file)
      const merged = mergeGroupLockVersions(base.content.trim() === '' ? undefined : parseGroupLock(base.content, base.file), current, parseGroupLock(theirs.content, theirs.file))
      completed = { exitCode: merged.conflicts.length ? 1 : 0, conflicts: merged.conflicts, written: false, diagnostics: [] }
      const persisted = await persistMerge({ destination, before: ours, revision: current.revision, lock: merged.lock,
        sources: [base, theirs], lease, barrier: context.transactionBarrier, assertAliases: () => aliases(paths, canonical) })
      completed.written = persisted.written
      completed.diagnostics = persisted.diagnostics
      if (persisted.diagnostics.length) completed.exitCode = 2
      return completed
    })
  } catch (error) {
    const safe = safeError(error, destination)
    return { exitCode: 2, conflicts: completed?.conflicts ?? [], written: completed?.written ?? false,
      diagnostics: [{ code: safe.code, severity: 'error', message: safe.message, ...(destination ? { file: destination } : {}) }] }
  }
}
