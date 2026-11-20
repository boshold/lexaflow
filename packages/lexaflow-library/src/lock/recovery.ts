import { createHash } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { assertWriteLease, canonicalWriteResource, withWriteResources, writeResourceGuardPath, type WriteControl, type WriteLease } from './coordinator.js'
import { isReservedTransactionResource, persistTransactionJournal, transactionJournalPath, TransactionJournalSchema, TransactionOwnerSchema, withTransactionJournalMutation, type TransactionJournal, type TransactionResource } from './transaction.js'
import { parseGroupLock } from './v8-codec.js'
import { GroupLockError } from './v8-errors.js'
import { hasCode } from '../utils/error-code.js'

export interface RecoveryScope {
  readonly anchor: string
  readonly projectLockPath: string | null
  readonly resources: readonly string[]
  /** Directories a project journal may name files in, besides the lock file's own; resources of the scope are always allowed */
  readonly projectRoots?: readonly string[]
}
export interface RecoveryRequest extends RecoveryScope {
  readonly lease?: WriteLease
  readonly control?: WriteControl
  readonly barrier?: (point: 'after-replace' | 'before-cleanup', journal: TransactionJournal) => void | Promise<void>
}
export class RecoveryConflictError extends Error {
  readonly code = 'RECOVERY_CONFLICT'
  constructor(readonly paths: readonly string[], detail: string) {
    super(`RECOVERY_CONFLICT ${paths.join(', ')}: ${detail}`)
    this.name = 'RecoveryConflictError'
  }
}
interface CanonicalScope {
  anchor: string
  projectLockPath: string | null
  resources: string[]
  projectRoots: string[]
  journalPath: string
}
interface FileSnapshot {
  hash: string | null
  bytes: Uint8Array | null
}
export interface RecoveryResourceInspection {
  resource: TransactionResource
  currentHash: string | null
  stageHash: string | null
  backupHash: string | null
}
export interface TransactionInspection {
  journal: TransactionJournal
  journalPath: string
  ownerStatus: 'guarded' | 'released' | 'unknown'
  guards: RecoveryGuardInspection[]
  outcome: 'before' | 'after'
  resources: RecoveryResourceInspection[]
}
export interface RecoveryGuardInspection {
  resource: string
  owner: TransactionJournal['owner'] | null
  state: 'guarded' | 'released' | 'unknown'
}
export interface RecoveryResult {
  recovered: boolean
  outcome: 'none' | 'before' | 'after'
  revision: number | null
}

function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
function conflict(files: readonly string[], detail: string): never {
  throw new RecoveryConflictError(files, detail)
}

async function canonicalScope(scope: RecoveryScope): Promise<CanonicalScope> {
  z.string().min(1).parse(scope.anchor)
  z.string().min(1).nullable().parse(scope.projectLockPath)
  z.array(z.string().min(1)).min(1).parse(scope.resources)
  const [anchor, projectLockPath, resources, roots] = await Promise.all([
    canonicalWriteResource(scope.anchor),
    scope.projectLockPath === null ? null : canonicalWriteResource(scope.projectLockPath),
    Promise.all(scope.resources.map(canonicalWriteResource)),
    Promise.all((scope.projectRoots ?? []).map(canonicalWriteResource)),
  ])
  const projectRoots = projectLockPath === null ? [] : [...new Set([path.dirname(projectLockPath), ...roots])]
  const journalPath = transactionJournalPath(anchor)
  const reserved = resources.filter(isReservedTransactionResource)
  if (reserved.length > 0) conflict(reserved, 'Data and lock destinations cannot use reserved transaction artifact paths')
  if (new Set(resources).size !== resources.length || resources.includes(journalPath)
    || !resources.includes(anchor) || (projectLockPath === null
      ? resources.length !== 1
      : projectLockPath !== anchor || !resources.includes(projectLockPath))) {
    conflict([anchor, ...resources], 'Invalid recovery resource scope')
  }
  return { anchor, projectLockPath, resources, projectRoots, journalPath }
}

/** Reject symlinks and non-files, including dangling links, before reading evidence. */
async function snapshot(file: string): Promise<FileSnapshot> {
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || await canonicalWriteResource(file) !== file) conflict([file], 'Recovery evidence must be a canonical regular file')
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) conflict([file], 'Recovery evidence changed while opening')
      const bytes = await handle.readFile()
      return { hash: hash(bytes), bytes }
    } finally { await handle.close() }
  } catch (cause) {
    if (hasCode(cause, 'ENOENT')) return { hash: null, bytes: null }
    if (cause instanceof RecoveryConflictError) throw cause
    conflict([file], 'Recovery evidence is unreadable or unsafe')
  }
}

/** `file` is `root` or below it; both are canonical absolute paths */
function insideTree(root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

async function journalSnapshot(scope: CanonicalScope): Promise<{ journal: TransactionJournal; hash: string } | null> {
  const captured = await snapshot(scope.journalPath)
  if (captured.bytes === null || captured.hash === null) return null
  let journal: TransactionJournal
  try { journal = TransactionJournalSchema.parse(JSON.parse(Buffer.from(captured.bytes).toString('utf8'))) }
  catch { conflict([scope.journalPath], 'Malformed transaction journal') }
  // A project journal may name outputs outside the current config scope (removed locale/namespace, changed
  // output.path); its own hash-checked resources are recovered under extra guards.
  if (journal.projectLockPath !== scope.projectLockPath
    || scope.projectLockPath === null && journal.resources.some(resource => !scope.resources.includes(resource.path))
    || journal.resources.some(resource => resource.path === scope.journalPath || isReservedTransactionResource(resource.path))
    || scope.projectLockPath === null && (journal.locale !== null || journal.resources.length !== 1 || journal.resources[0]?.path !== scope.anchor)) {
    conflict([scope.journalPath, ...journal.resources.map(resource => resource.path)], 'Journal does not belong to this recovery scope')
  }
  const escaping = scope.projectLockPath === null ? [] : journal.resources.filter(resource => !scope.resources.includes(resource.path)
    && !scope.projectRoots.some(root => insideTree(root, resource.path)))
  if (escaping.length > 0) conflict(escaping.map(resource => resource.path), `Journal names files outside the project directory (${scope.projectRoots.join(', ')}); refusing recovery`)
  for (const resource of journal.resources) {
    if (await canonicalWriteResource(resource.path) !== resource.path) conflict([resource.path], 'Transaction resource alias changed')
  }
  const paths = [scope.journalPath, ...journal.resources.flatMap(resource => [resource.path, resource.stagedPath,
    ...(resource.backupPath === null ? [] : [resource.backupPath])])]
  const guarded = [...scope.resources, ...journal.resources.map(resource => resource.path)]
  if (new Set(paths).size !== paths.length || paths.some(file => guarded.some(resource => file === writeResourceGuardPath(resource)))) {
    conflict(paths, 'Transaction paths overlap recovery evidence or guards')
  }
  return { journal, hash: captured.hash }
}

export async function inspectTransactionGuards(journal: TransactionJournal): Promise<RecoveryGuardInspection[]> {
  const guards: RecoveryGuardInspection[] = []
  for (const resource of journal.resources) {
    const guard = writeResourceGuardPath(resource.path)
    try {
      if (!(await fs.lstat(guard)).isDirectory() || await canonicalWriteResource(guard) !== guard) throw new Error('Unsafe guard')
      const names = await fs.readdir(guard)
      if (names.length !== 1 || !names[0]) throw new Error('Ambiguous guard')
      const captured = await snapshot(path.join(guard, names[0]))
      if (captured.bytes === null) throw new Error('Missing guard owner')
      const owner = TransactionOwnerSchema.parse(JSON.parse(Buffer.from(captured.bytes).toString('utf8')))
      if (names[0] !== `${owner.pid}-${owner.token}.owner`) throw new Error('Mismatched guard owner')
      guards.push({ resource: resource.path, owner, state: 'guarded' })
    } catch (cause) {
      guards.push({ resource: resource.path, owner: null, state: hasCode(cause, 'ENOENT') ? 'released' : 'unknown' })
    }
  }
  return guards
}

async function inspectResources(journal: TransactionJournal): Promise<RecoveryResourceInspection[]> {
  const observed: RecoveryResourceInspection[] = []
  for (const resource of journal.resources) {
    const [current, stage, backup] = await Promise.all([
      snapshot(resource.path), snapshot(resource.stagedPath),
      resource.backupPath === null ? Promise.resolve<FileSnapshot>({ hash: null, bytes: null }) : snapshot(resource.backupPath),
    ])
    if (current.hash !== resource.beforeHash && current.hash !== resource.afterHash) conflict([resource.path], 'Destination contains unexpected bytes')
    if (stage.hash !== null && stage.hash !== resource.afterHash) conflict([resource.stagedPath], 'Staged bytes do not match the recorded hash')
    if (backup.hash !== null && backup.hash !== resource.beforeHash) conflict([resource.backupPath ?? resource.path], 'Backup bytes do not match the recorded hash')
    if (resource.path === journal.projectLockPath) {
      for (const [file, captured, revision] of [
        [resource.path, current, current.hash === resource.afterHash ? journal.afterRevision : journal.beforeRevision],
        [resource.stagedPath, stage, journal.afterRevision],
        [resource.backupPath ?? resource.path, backup, journal.beforeRevision],
      ] satisfies [string, FileSnapshot, number | null][]) {
        if (captured.bytes === null) continue
        if (journal.lockRebuild === true && revision === null && captured.hash === resource.beforeHash) {
          try { parseGroupLock(Buffer.from(captured.bytes).toString('utf8'), file) }
          catch (cause) { if (cause instanceof GroupLockError) continue; throw cause }
          conflict([file], 'A valid original project lock requires its recorded revision')
        }
        try {
          if (parseGroupLock(Buffer.from(captured.bytes).toString('utf8'), file).revision !== revision) conflict([file], 'Lock revision does not match the journal')
        } catch { conflict([file], 'Invalid recorded project lock') }
      }
    }
    observed.push({ resource, currentHash: current.hash, stageHash: stage.hash, backupHash: backup.hash })
  }
  return observed
}

function recoveryOutcome(journal: TransactionJournal, resources: readonly RecoveryResourceInspection[]): 'before' | 'after' {
  const forward = resources.every(item => item.currentHash === item.resource.afterHash || item.stageHash === item.resource.afterHash)
  const backward = resources.every(item => item.currentHash === item.resource.beforeHash
    || item.resource.beforeHash === null || item.backupHash === item.resource.beforeHash)
  if (journal.state === 'committed') {
    if (journal.recovery === 'before' || resources.some(item => item.currentHash !== item.resource.afterHash)) {
      conflict(resources.map(item => item.resource.path), 'Committed transaction has changed destinations')
    }
    return 'after'
  }
  if (journal.recovery === 'after' ? forward : journal.recovery === 'before' ? backward : forward || backward) {
    return journal.recovery ?? (forward ? 'after' : 'before')
  }
  conflict(resources.flatMap(item => [item.resource.path, item.resource.stagedPath, ...(item.resource.backupPath === null ? [] : [item.resource.backupPath])]), 'Required recovery data is missing')
}

/** Read-only evidence inspection. A matching owner guard is conservative, not a PID-liveness claim. */
export async function inspectPendingTransaction(scope: RecoveryScope): Promise<TransactionInspection | null> {
  const canonical = await canonicalScope(scope)
  const captured = await journalSnapshot(canonical)
  if (captured === null) return null
  const resources = await inspectResources(captured.journal)
  const outcome = recoveryOutcome(captured.journal, resources)
  const guards = await inspectTransactionGuards(captured.journal)
  const ownerStatus = guards.some(guard => guard.state === 'unknown') ? 'unknown'
    : guards.some(guard => guard.owner !== null && JSON.stringify(guard.owner) === JSON.stringify(captured.journal.owner)) ? 'guarded' : 'released'
  return { journal: captured.journal, journalPath: canonical.journalPath, ownerStatus, guards, outcome, resources }
}

/** Local process-crash recovery; no cross-file atomicity, NFS or power-loss guarantee. Call before replanning. */
export async function recoverPendingTransaction(request: RecoveryRequest): Promise<RecoveryResult> {
  const canonical = await canonicalScope(request)
  const outsideScope = async () => (await journalSnapshot(canonical))?.journal.resources.map(resource => resource.path)
    .filter(resource => !canonical.resources.includes(resource)) ?? []
  const recover = async (lease: WriteLease, held: readonly string[]): Promise<RecoveryResult> => {
    await assertWriteLease(lease, canonical.resources)
    const outside = await outsideScope()
    if (outside.length === 0) return recoverJournal(lease)
    if (outside.every(resource => held.includes(resource))) return recoverJournal(lease, lease, outside)
    // Holding the caller's guards out of sorted order: one attempt, never a wait that could deadlock
    return withWriteResources(outside, extra => recoverJournal(lease, extra, outside), { ...request.control, timeoutMs: 0 })
  }
  const recoverJournal = async (lease: WriteLease, extra?: WriteLease, outside: readonly string[] = []): Promise<RecoveryResult> => {
    const validateLease = async () => {
      await assertWriteLease(lease, canonical.resources)
      if (extra !== undefined) await assertWriteLease(extra, outside)
      const current = await canonicalScope(request)
      if (JSON.stringify(current) !== JSON.stringify(canonical)) conflict(canonical.resources, 'Recovery resource aliases changed')
    }
    await validateLease()
    const captured = await journalSnapshot(canonical)
    if (captured === null) return { recovered: false, outcome: 'none', revision: null }
    const { journal } = captured
    if (journal.resources.some(resource => !canonical.resources.includes(resource.path) && !outside.includes(resource.path))) {
      conflict([canonical.journalPath], 'Transaction journal changed while acquiring its resources')
    }
    let journalHash = captured.hash
    let observed = await inspectResources(journal)
    const outcome = recoveryOutcome(journal, observed)
    const validateEvidence = async () => {
      await validateLease()
      if ((await snapshot(canonical.journalPath)).hash !== journalHash) conflict([canonical.journalPath], 'Transaction journal changed')
      const current = await inspectResources(journal)
      if (current.some((item, index) => item.currentHash !== observed[index]?.currentHash
        || item.stageHash !== observed[index]?.stageHash || item.backupHash !== observed[index]?.backupHash)) {
        conflict(journal.resources.map(resource => resource.path), 'Recovery evidence changed')
      }
    }
    const persist = async () => {
      await persistTransactionJournal(canonical.journalPath, journal)
      journalHash = hash(Buffer.from(JSON.stringify(TransactionJournalSchema.parse(journal), null, 2) + '\n'))
    }
    await validateEvidence()
    if (JSON.stringify(journal.owner) !== JSON.stringify(lease.owner) || journal.state !== 'committed' && journal.recovery === undefined) {
      journal.owner = { ...lease.owner }
      if (journal.state !== 'committed') journal.recovery = outcome
      await persist()
    }
    for (const [index, item] of observed.entries()) {
      const desired = outcome === 'after' ? item.resource.afterHash : item.resource.beforeHash
      if (item.currentHash === desired) continue
      await validateEvidence()
      const from = outcome === 'after' ? item.resource.stagedPath : item.resource.backupPath
      if (desired === null) await fs.unlink(item.resource.path)
      else if (from !== null) await fs.rename(from, item.resource.path)
      else conflict([item.resource.path], 'Missing recovery snapshot')
      observed[index] = { ...item, currentHash: desired,
        stageHash: outcome === 'after' ? null : item.stageHash,
        backupHash: outcome === 'before' ? null : item.backupHash }
      await request.barrier?.('after-replace', TransactionJournalSchema.parse(journal))
    }
    await validateEvidence()
    if (outcome === 'after' && journal.state !== 'committed') {
      journal.state = 'committed'
      for (const resource of journal.resources) resource.replaced = true
      await persist()
    }
    await request.barrier?.('before-cleanup', TransactionJournalSchema.parse(journal))
    await validateEvidence()
    for (const item of observed) {
      for (const [file, expected] of [[item.resource.stagedPath, item.stageHash], [item.resource.backupPath, item.backupHash]] satisfies [string | null, string | null][]) {
        if (file === null || expected === null) continue
        await validateLease()
        if ((await snapshot(file)).hash !== expected) conflict([file], 'Recovery artifact changed before cleanup')
        await fs.unlink(file)
      }
    }
    await validateLease()
    if ((await snapshot(canonical.journalPath)).hash !== journalHash) conflict([canonical.journalPath], 'Transaction journal changed before cleanup')
    await fs.unlink(canonical.journalPath)
    return { recovered: true, outcome, revision: outcome === 'after' ? journal.afterRevision : journal.beforeRevision }
  }
  const operation = (lease: WriteLease, held: readonly string[]) => withTransactionJournalMutation(canonical.journalPath, canonical.resources, () => recover(lease, held))
  if (request.lease !== undefined) return operation(request.lease, [])
  // Own acquisition: every guard in one sorted pass; a journal that changes meanwhile is a conflict
  const outside = await outsideScope()
  return withWriteResources([...canonical.resources, ...outside], lease => operation(lease, outside), request.control)
}
