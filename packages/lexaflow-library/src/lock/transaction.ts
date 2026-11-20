import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { mergeGroupedValues, parseGroupedDocument, readGroupedValue, serializeGroupedDocument, type RuntimeContainer, type RuntimeValue } from '../emitters/grouped.js'
import type { RuntimeGroup } from '../types/runtime-group.js'
import { SourcePathSchema, type SourcePath } from '../types/source-tree.js'
import { assertWriteLease, canonicalWriteResource, withWriteResources, writeResourceGuardPath, type WriteLease } from './coordinator.js'
import { emptyGroupLock, parseGroupLock, renderGroupLock, renderValidatedGroupLockPayload, serializeGroupLockPayload, withGroupTargets, withValidatedGroupTargets } from './v8-codec.js'
import { GroupLockError } from './v8-errors.js'
import { GroupHashSchema, GroupLockSchema, type GroupLock, type TargetState } from './v8-schema.js'
import { hasCode } from '../utils/error-code.js'
import { isPathPrefix } from '../utils/source-path.js'

const AbsolutePathSchema = z.string().min(1).refine(value => path.isAbsolute(value) && path.resolve(value) === value)
const RevisionSchema = z.number().int().nonnegative()
export const TransactionOwnerSchema = z.strictObject({ pid: z.number().int().positive(), startedAt: z.iso.datetime(), token: z.uuid(),
  hostname: z.string().optional(), machineId: z.string().optional(), bootId: z.string().optional(), pidNamespace: z.string().optional(), processStart: z.string().optional() })
export const TransactionResourceSchema = z.strictObject({
  path: AbsolutePathSchema,
  beforeHash: GroupHashSchema.nullable(),
  afterHash: GroupHashSchema,
  backupPath: AbsolutePathSchema.nullable(),
  stagedPath: AbsolutePathSchema,
  replaced: z.boolean(),
})
export const TransactionJournalSchema = z.strictObject({
  version: z.literal(1),
  id: z.uuid(),
  locale: z.string().min(1).nullable(),
  projectLockPath: AbsolutePathSchema.nullable(),
  lockRebuild: z.literal(true).optional(),
  merge: z.literal(true).optional(),
  beforeRevision: RevisionSchema.nullable(),
  afterRevision: RevisionSchema.nullable(),
  state: z.enum(['prepared', 'committing', 'committed']),
  recovery: z.enum(['before', 'after']).optional(),
  resources: z.array(TransactionResourceSchema).min(1),
  owner: TransactionOwnerSchema,
}).superRefine((journal, ctx) => {
  const untrustedRebuild = journal.lockRebuild === true && journal.projectLockPath !== null
    && journal.beforeRevision === null && journal.afterRevision === 1
    && journal.resources.at(-1)?.beforeHash !== null
  const mergeTransition = journal.merge === true && journal.projectLockPath !== null
    && journal.lockRebuild === undefined && journal.locale === null && journal.resources.length === 1
    && journal.beforeRevision !== null && journal.afterRevision !== null && journal.afterRevision > journal.beforeRevision
    && (journal.resources[0]?.beforeHash !== null || journal.beforeRevision === 0)
  if (journal.merge === true ? !mergeTransition : journal.projectLockPath === null
    ? journal.lockRebuild !== undefined || journal.beforeRevision !== null || journal.afterRevision !== null
    : !untrustedRebuild && (journal.beforeRevision === null || journal.afterRevision !== journal.beforeRevision + 1)) {
    ctx.addIssue({ code: 'custom', message: 'Invalid project revision transition' })
  }
  const paths = new Set<string>()
  for (const resource of journal.resources) {
    if (paths.has(resource.path)) ctx.addIssue({ code: 'custom', message: 'Duplicate transaction resource' })
    paths.add(resource.path)
    if (resource.stagedPath !== transactionArtifactPath(resource.path, journal.id, 'stage')
      || resource.backupPath !== (resource.beforeHash === null ? null : transactionArtifactPath(resource.path, journal.id, 'backup'))) {
      ctx.addIssue({ code: 'custom', message: 'Resource artifacts must be adjacent and transaction-bound' })
    }
  }
  if (journal.projectLockPath !== null && journal.resources.at(-1)?.path !== journal.projectLockPath) {
    ctx.addIssue({ code: 'custom', message: 'The project lock must be the final transaction resource' })
  }
  if (journal.state === 'prepared' && journal.resources.some(resource => resource.replaced)
    || journal.state === 'committed' && journal.resources.some(resource => !resource.replaced)) {
    ctx.addIssue({ code: 'custom', message: 'Journal progress does not match its phase' })
  }
})
export type TransactionJournal = z.infer<typeof TransactionJournalSchema>
export type TransactionResource = z.infer<typeof TransactionResourceSchema>
export type TransactionBarrier = 'staged' | 'prepared' | 'before-replace' | 'after-replace' | 'committed'

export interface TransactionSnapshot {
  readonly file: string
  readonly hash: string | null
}
export type TransactionPrune = { readonly kind: 'property'; readonly path: SourcePath }
  | { readonly kind: 'array-tail'; readonly path: SourcePath; readonly length: number }
export type TransactionOutput = {
  readonly kind: 'runtime'
  readonly snapshot: TransactionSnapshot
  readonly groups: readonly RuntimeGroup[]
  readonly values: ReadonlyMap<string, string>
  readonly containers?: readonly RuntimeContainer[]
  readonly prunes?: readonly TransactionPrune[]
} | {
  readonly kind: 'authoring'
  readonly snapshot: TransactionSnapshot
  readonly bytes: Uint8Array | string
}
export interface GroupTransactionPlan {
  readonly locale: string | null
  readonly sources: readonly TransactionSnapshot[]
  readonly outputs: readonly TransactionOutput[]
  readonly project: {
    readonly snapshot: TransactionSnapshot
    readonly expectedRevision: number | null
    readonly resetLock?: true
    readonly mergeLock?: GroupLock
    readonly patches?: readonly { readonly id: string; readonly target?: TargetState }[]
  } | null
  readonly lease?: WriteLease
  readonly onCommitted?: (result: GroupTransactionResult) => void
  readonly barrier?: (point: TransactionBarrier, journal: TransactionJournal) => void | Promise<void>
}
export interface GroupTransactionResult {
  changed: boolean
  revision: number | null
  journalPath: string | null
}
export type TransactionErrorCode = 'SOURCE_CHANGED' | 'OUTPUT_CHANGED' | 'LOCK_CHANGED' | 'TRANSACTION_INVALID' | 'RECOVERY_REQUIRED' | 'TRANSACTION_BUSY'
export class TransactionError extends Error {
  constructor(readonly code: TransactionErrorCode, readonly file: string, detail: string) {
    super(`${code} ${file}: ${detail}`)
    this.name = 'TransactionError'
  }
}

const activeMutationPaths = new Set<string>()

/** A resource lease can be shared by concurrent callbacks; its journal still has one mutator. */
export async function withTransactionJournalMutation<T>(journalPath: string, resources: readonly string[], operation: () => Promise<T>): Promise<T> {
  const reserved = [...new Set([journalPath, ...resources])]
  if (reserved.some(resource => activeMutationPaths.has(resource))) {
    throw new TransactionError('TRANSACTION_BUSY', journalPath, 'Transaction journal or resource is already being mutated')
  }
  for (const resource of reserved) activeMutationPaths.add(resource)
  try { return await operation() }
  finally {
    for (const resource of reserved) activeMutationPaths.delete(resource)
  }
}

const journalSuffix = '.lexaflow-transaction.json'
const uuidPattern = '[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}'
const reservedStagePattern = new RegExp(`(?:\\.lexaflow-${uuidPattern}\\.(?:stage|backup)|\\.lexaflow-transaction\\.json\\.${uuidPattern}\\.stage|\\.lexaflow-write\\.${uuidPattern}\\.stage)$`)

/** Data and lock paths cannot occupy the transaction protocol's files or directories. */
export function isReservedTransactionResource(resource: string): boolean {
  return path.resolve(resource).split(path.sep).some(component => component.endsWith(journalSuffix)
    || component.endsWith(writeResourceGuardPath('')) || reservedStagePattern.test(component))
}

export function transactionJournalPath(anchor: string): string {
  return `${path.resolve(anchor)}${journalSuffix}`
}
export function transactionArtifactPath(resource: string, id: string, kind: 'stage' | 'backup'): string {
  return `${resource}.lexaflow-${id}.${kind}`
}
function fingerprint(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}
async function readBytes(file: string): Promise<Uint8Array | null> {
  try { return await fs.readFile(file) }
  catch (cause) { if (hasCode(cause, 'ENOENT')) return null; throw cause }
}
async function compareSnapshot(snapshot: TransactionSnapshot, code: TransactionErrorCode): Promise<Uint8Array | null> {
  z.string().min(1).parse(snapshot.file)
  GroupHashSchema.nullable().parse(snapshot.hash)
  const bytes = await readBytes(snapshot.file)
  if ((bytes === null ? null : fingerprint(bytes)) !== snapshot.hash) {
    throw new TransactionError(code, snapshot.file, 'Original planning snapshot no longer matches disk')
  }
  return bytes
}
async function writeFlushed(file: string, bytes: Uint8Array | string, created?: () => void): Promise<void> {
  const handle = await fs.open(file, 'wx')
  created?.()
  try { await handle.writeFile(bytes); await handle.sync() }
  finally { await handle.close() }
}
export async function persistTransactionJournal(file: string, journal: TransactionJournal): Promise<void> {
  const stage = `${file}.${randomUUID()}.stage`
  let created = false
  try {
    await writeFlushed(stage, JSON.stringify(TransactionJournalSchema.parse(journal), null, 2) + '\n', () => { created = true })
    await fs.rename(stage, file)
  } finally { if (created) await fs.rm(stage, { force: true }) }
}
interface PreparedWrite {
  file: string
  before: Uint8Array | null
  after: Uint8Array | string
}

function pruneRuntimeDocument(document: RuntimeValue, output: RuntimeTransactionOutput): RuntimeValue {
  for (const prune of output.prunes ?? []) {
    const address = SourcePathSchema.parse(prune.path)
    const current = readGroupedValue(document, address)
    // Removing a scalar leaf that blocks a new nested message (`a` -> `a.b`) is allowed.
    const blockingLeaf = prune.kind === 'property' && current.present && current.blockedAt === undefined
      && (typeof current.value !== 'object' || current.value === null)
    const overlaps = output.groups.some(group => output.values.has(group.id)
      && address.every((segment, index) => group.runtimeKey[index] === segment)
      && (prune.kind === 'property' ? !blockingLeaf || group.runtimeKey.length === address.length : typeof group.runtimeKey[address.length] === 'number'
        && Number(group.runtimeKey[address.length]) >= prune.length))
    if (overlaps) throw new TransactionError('TRANSACTION_INVALID', output.snapshot.file, 'Pruned addresses cannot also receive values')
    if (prune.kind === 'array-tail') {
      const observed = readGroupedValue(document, address)
      const length = z.number().int().nonnegative().parse(prune.length)
      if (!observed.present || observed.blockedAt !== undefined || !Array.isArray(observed.value) || length > observed.value.length) {
        throw new TransactionError('TRANSACTION_INVALID', output.snapshot.file, 'Array prune requires a complete contiguous tail')
      }
      observed.value.length = length
    } else {
      const key = address.at(-1)
      const parent = readGroupedValue(document, address.slice(0, -1))
      if (typeof key !== 'string' || !parent.present || parent.blockedAt !== undefined
        || parent.value === null || typeof parent.value !== 'object' || Array.isArray(parent.value)) {
        throw new TransactionError('TRANSACTION_INVALID', output.snapshot.file, 'Property prune requires an object parent; array indices cannot be removed')
      }
      delete parent.value[key]
      // A namespace emptied by the prune gives way to a new leaf at its path (`a.b` -> `a`)
      let path = address.slice(0, -1)
      while (path.length > 0 && output.groups.some(group => output.values.has(group.id) && group.runtimeKey.length === path.length && isPathPrefix(path, group.runtimeKey))) {
        const empty = readGroupedValue(document, path)
        const holder = readGroupedValue(document, path.slice(0, -1))
        const last = path.at(-1)
        if (typeof last !== 'string' || !isEmptyObject(empty.value) || holder.value === null || typeof holder.value !== 'object' || Array.isArray(holder.value)) break
        delete holder.value[last]
        path = path.slice(0, -1)
      }
    }
  }
  return document
}

function isEmptyObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0
}

function withoutLocale(lock: GroupLock, locale: string): GroupLock {
  const groups: GroupLock['groups'] = {}
  for (const [id, group] of Object.entries(lock.groups)) {
    const targets = Object.fromEntries(Object.entries(group.targets).filter(([key]) => key !== locale))
    if (Object.keys(targets).length > 0) Object.defineProperty(groups, id, { value: { targets }, enumerable: true, configurable: true, writable: true })
  }
  return { ...lock, groups }
}

export type RuntimeTransactionOutput = Extract<TransactionOutput, { kind: 'runtime' }>

/** Applies prunes, then values, to a copy of the original runtime document. */
export function renderRuntimeOutput(original: RuntimeValue | undefined, output: RuntimeTransactionOutput): RuntimeValue {
  const existing = original === undefined
    ? output.prunes?.length ? pruneRuntimeDocument({}, output) : undefined
    : pruneRuntimeDocument(structuredClone(original), output)
  return mergeGroupedValues(output.groups, output.values, {
    ...(existing === undefined ? {} : { existing }),
    ...(output.containers === undefined ? {} : { containers: output.containers }),
  })
}

/** Recoverable local-process commits; arbitrary external editor races remain possible. */
export async function commitGroupTransaction(plan: GroupTransactionPlan): Promise<GroupTransactionResult> {
  if (plan.project === null && (plan.locale !== null || plan.outputs.length !== 1 || plan.outputs[0]?.kind !== 'authoring')) {
    throw new TransactionError('TRANSACTION_INVALID', '', 'Standalone import requires exactly one authoring destination')
  }
  if (plan.project?.mergeLock !== undefined && (plan.locale !== null || plan.outputs.length !== 0
    || plan.project.resetLock !== undefined || plan.project.patches !== undefined)) {
    throw new TransactionError('TRANSACTION_INVALID', plan.project.snapshot.file, 'Whole-lock merges require a state-only project transaction')
  }
  z.string().min(1).nullable().parse(plan.locale)
  const outputPaths = await Promise.all(plan.outputs.map(output => canonicalWriteResource(output.snapshot.file)))
  const lockPath = plan.project === null ? null : await canonicalWriteResource(plan.project.snapshot.file)
  const resources = [...outputPaths, ...(lockPath === null ? [] : [lockPath])]
  const reserved = resources.find(isReservedTransactionResource)
  if (reserved !== undefined) throw new TransactionError('TRANSACTION_INVALID', reserved, 'Data and lock destinations cannot use reserved transaction artifact paths')
  if (new Set(resources).size !== resources.length) {
    throw new TransactionError('TRANSACTION_INVALID', '', 'Output and project lock resources must be distinct')
  }
  const anchor = lockPath ?? outputPaths[0]
  if (anchor === undefined) throw new TransactionError('TRANSACTION_INVALID', '', 'Missing transaction anchor')
  const journalPath = transactionJournalPath(anchor)
  if (resources.includes(journalPath)
    || (await Promise.all(plan.sources.map(source => canonicalWriteResource(source.file)))).includes(journalPath)) {
    throw new TransactionError('TRANSACTION_INVALID', journalPath, 'Transaction journal cannot overlap an input or destination')
  }
  const commit = async (lease: WriteLease): Promise<GroupTransactionResult> => {
    const validateLease = async () => {
      await assertWriteLease(lease, resources)
      const current = await Promise.all([
        ...plan.outputs.map(output => canonicalWriteResource(output.snapshot.file)),
        ...(plan.project === null ? [] : [canonicalWriteResource(plan.project.snapshot.file)]),
      ])
      if (current.some((file, index) => file !== resources[index])) {
        throw new TransactionError('TRANSACTION_INVALID', '', 'A write resource alias changed after planning')
      }
    }
    await validateLease()
    if (await readBytes(journalPath) !== null) {
      throw new TransactionError('RECOVERY_REQUIRED', journalPath, 'Existing transaction must be recovered before replanning')
    }
    for (const source of plan.sources) await compareSnapshot(source, 'SOURCE_CHANGED')
    const writes: PreparedWrite[] = []
    for (const [index, output] of plan.outputs.entries()) {
      const file = outputPaths[index]!
      const before = await compareSnapshot(output.snapshot, 'OUTPUT_CHANGED')
      if (output.kind === 'runtime' && (output.groups.some(group => path.resolve(group.outputPath) !== path.resolve(output.snapshot.file)
        || plan.locale !== null && group.locale !== plan.locale))) {
        throw new TransactionError('TRANSACTION_INVALID', file, 'Runtime groups must match the output and selected locale')
      }
      let after: Uint8Array | string
      if (output.kind === 'authoring') {
        after = typeof output.bytes === 'string' ? output.bytes : Uint8Array.from(output.bytes)
      } else {
        const original = before === null ? undefined : parseGroupedDocument(Buffer.from(before).toString('utf8'))
        const document = renderRuntimeOutput(original, output)
        if (before !== null && isDeepStrictEqual(original, document)) continue
        after = serializeGroupedDocument(document)
      }
      if (before === null || fingerprint(before) !== fingerprint(after)) writes.push({ file, before, after })
    }
    let beforeRevision: number | null = null
    let afterRevision: number | null = null
    if (plan.project !== null && lockPath !== null) {
      const before = await compareSnapshot(plan.project.snapshot, 'LOCK_CHANGED')
      z.literal(true).optional().parse(plan.project.resetLock)
      let lock = emptyGroupLock()
      let trusted = true
      if (before !== null) {
        try { lock = parseGroupLock(Buffer.from(before).toString('utf8'), lockPath) }
        catch (cause) {
          if (plan.project.resetLock !== true || !(cause instanceof GroupLockError)) throw cause
          trusted = false
        }
      }
      if ((trusted ? lock.revision : null) !== plan.project.expectedRevision) {
        throw new TransactionError('LOCK_CHANGED', lockPath, 'Original project revision no longer matches')
      }
      beforeRevision = trusted ? lock.revision : null
      if (plan.project.resetLock === true && trusted && plan.locale === null) {
        throw new TransactionError('TRANSACTION_INVALID', lockPath, 'Resetting a readable lock requires a locale')
      }
      // A readable lock resets only the transaction locale; an unreadable one is replaced wholesale.
      let next = plan.project.mergeLock !== undefined ? GroupLockSchema.parse(plan.project.mergeLock)
        : plan.project.resetLock !== true ? lock
          : trusted && plan.locale !== null ? withoutLocale(lock, plan.locale) : { ...emptyGroupLock(), revision: lock.revision }
      const patches = plan.project.patches ?? []
      if (patches.length > 0) {
        if (plan.locale === null || new Set(patches.map(patch => patch.id)).size !== patches.length) {
          throw new TransactionError('TRANSACTION_INVALID', lockPath, 'Target patches require a locale and unique group IDs')
        }
        next = plan.project.mergeLock === undefined ? withValidatedGroupTargets(next, plan.locale, patches) : withGroupTargets(next, plan.locale, patches)
      }
      const payload = serializeGroupLockPayload(next)
      const payloadChanged = payload !== renderValidatedGroupLockPayload(lock)
      if (!trusted || writes.length > 0 || payloadChanged) {
        if (plan.project.mergeLock !== undefined && next.revision <= lock.revision) {
          throw new TransactionError('TRANSACTION_INVALID', lockPath, 'Merged revision must advance the current project revision')
        }
        afterRevision = RevisionSchema.parse(plan.project.mergeLock === undefined ? lock.revision + 1 : next.revision)
        const after = renderGroupLock(afterRevision, payload)
        writes.push({ file: lockPath, before, after })
      }
    }
    if (writes.length === 0) return { changed: false, revision: beforeRevision, journalPath: null }
    const id = randomUUID()
    const journal: TransactionJournal = {
      version: 1, id, locale: plan.locale, projectLockPath: lockPath, beforeRevision,
      afterRevision,
      ...(plan.project?.resetLock === true ? { lockRebuild: true } : {}),
      ...(plan.project?.mergeLock === undefined ? {} : { merge: true }),
      state: 'prepared', owner: { ...lease.owner },
      resources: writes.map(write => ({
        path: write.file, beforeHash: write.before === null ? null : fingerprint(write.before), afterHash: fingerprint(write.after),
        backupPath: write.before === null ? null : transactionArtifactPath(write.file, id, 'backup'),
        stagedPath: transactionArtifactPath(write.file, id, 'stage'), replaced: false,
      })),
    }
    const cleanupPaths: string[] = []
    let published = false
    const barrier = async (point: TransactionBarrier) => {
      await plan.barrier?.(point, TransactionJournalSchema.parse(journal))
    }
    try {
      for (const [index, write] of writes.entries()) {
        const resource = journal.resources[index]!
        await writeFlushed(resource.stagedPath, write.after, () => { cleanupPaths.push(resource.stagedPath) })
        if (resource.backupPath !== null && write.before !== null) {
          const backup = resource.backupPath
          await writeFlushed(backup, write.before, () => { cleanupPaths.push(backup) })
        }
      }
      await barrier('staged')
      await validateLease()
      for (const source of plan.sources) await compareSnapshot(source, 'SOURCE_CHANGED')
      for (const output of plan.outputs) await compareSnapshot(output.snapshot, 'OUTPUT_CHANGED')
      if (plan.project !== null) await compareSnapshot(plan.project.snapshot, 'LOCK_CHANGED')
      await persistTransactionJournal(journalPath, journal)
      published = true
      await barrier('prepared')
      journal.state = 'committing'
      await persistTransactionJournal(journalPath, journal)
      for (const resource of journal.resources) {
        await barrier('before-replace')
        await validateLease()
        for (const source of plan.sources) await compareSnapshot(source, 'SOURCE_CHANGED')
        for (const output of plan.outputs) {
          const file = await canonicalWriteResource(output.snapshot.file)
          const progress = journal.resources.find(entry => entry.path === file)
          await compareSnapshot({ file, hash: progress?.replaced ? progress.afterHash : output.snapshot.hash }, 'OUTPUT_CHANGED')
        }
        if (plan.project !== null && lockPath !== null) {
          await compareSnapshot({ file: lockPath, hash: plan.project.snapshot.hash }, 'LOCK_CHANGED')
        }
        await fs.rename(resource.stagedPath, resource.path)
        resource.replaced = true
        await persistTransactionJournal(journalPath, journal)
        await barrier('after-replace')
      }
      journal.state = 'committed'
      await persistTransactionJournal(journalPath, journal)
      plan.onCommitted?.({ changed: true, revision: journal.afterRevision, journalPath })
      await barrier('committed')
      for (const artifact of cleanupPaths) await fs.rm(artifact, { force: true })
      await fs.rm(journalPath)
      return { changed: true, revision: journal.afterRevision, journalPath }
    } finally {
      // Published journals own their evidence until successful cleanup or recovery.
      if (!published) for (const artifact of cleanupPaths) await fs.rm(artifact, { force: true })
    }
  }
  const operation = (lease: WriteLease) => withTransactionJournalMutation(journalPath, resources, () => commit(lease))
  return plan.lease === undefined ? withWriteResources(resources, operation) : operation(plan.lease)
}
