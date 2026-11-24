import { createHash, randomUUID } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withWriteResources, writeResourceGuardPath } from '../../../src/lock/coordinator.js'
import { inspectPendingTransaction, recoverPendingTransaction } from '../../../src/lock/recovery.js'
import { persistTransactionJournal, transactionArtifactPath, transactionJournalPath, type TransactionJournal } from '../../../src/lock/transaction.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'lexaflow-evidence-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function fixture(current: string, stage: string | null, backup: string | null, state: TransactionJournal['state'], recovery?: TransactionJournal['recovery']) {
  const file = join(root, 'source.json')
  const journalPath = transactionJournalPath(file)
  const id = randomUUID()
  const owner = { pid: process.pid, startedAt: new Date().toISOString(), token: randomUUID() }
  const stagedPath = transactionArtifactPath(file, id, 'stage')
  const backupPath = transactionArtifactPath(file, id, 'backup')
  const resource = { path: file, stagedPath, backupPath, beforeHash: hash('old'), afterHash: hash('new'), replaced: state === 'committed' }
  const journal: TransactionJournal = { version: 1, id, owner, locale: null, projectLockPath: null, state,
    beforeRevision: null, afterRevision: null, resources: [resource], ...(recovery && { recovery }) }
  await writeFile(file, current)
  await writeFile(journalPath, JSON.stringify(journal))
  if (stage !== null) await writeFile(stagedPath, stage)
  if (backup !== null) await writeFile(backupPath, backup)
  return { file, journalPath, journal, resource, scope: { anchor: file, projectLockPath: null, resources: [file] } }
}

describe('recovery evidence', () => {
  const cases: [string, string | null, string | null, TransactionJournal['state'], TransactionJournal['recovery'], 'before' | 'after'][] = [
    ['old', 'new', 'old', 'prepared', undefined, 'after'],
    ['old', null, null, 'committing', undefined, 'before'],
    ['new', null, 'old', 'committing', 'before', 'before'],
    ['old', 'new', null, 'committing', 'after', 'after'],
    ['new', null, null, 'committed', undefined, 'after'],
  ]
  it.each(cases)('recovers current=%s stage=%s backup=%s phase=%s pinned=%s to %s', async (current, stage, backup, state, recovery, outcome) => {
    const { file, journalPath, journal, resource, scope } = await fixture(current, stage, backup, state, recovery)
    expect(await inspectPendingTransaction(scope)).toEqual({ journal, journalPath, outcome, ownerStatus: 'released',
      guards: [{ resource: file, state: 'released', owner: null }],
      resources: [{ resource, currentHash: hash(current), stageHash: stage && hash(stage), backupHash: backup && hash(backup) }] })
    expect(await recoverPendingTransaction(scope)).toEqual({ recovered: true, outcome, revision: null })
    expect(await readFile(file, 'utf8')).toBe(outcome === 'after' ? 'new' : 'old')
    for (const artifact of [journalPath, resource.stagedPath, resource.backupPath]) {
      await expect(readFile(artifact)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(await recoverPendingTransaction(scope)).toEqual({ recovered: false, outcome: 'none', revision: null })
  })

  it.each([
    ['edit', 'new', 'old', 'current', 'Destination contains unexpected bytes'],
    ['old', 'edit', 'old', 'stage', 'Staged bytes do not match the recorded hash'],
    ['old', 'new', 'edit', 'backup', 'Backup bytes do not match the recorded hash'],
  ] as const)('identifies the changed %s/%s/%s evidence', async (current, stage, backup, kind, detail) => {
    const { file, journalPath, resource, scope } = await fixture(current, stage, backup, 'committing')
    const path = { current: file, stage: resource.stagedPath, backup: resource.backupPath }[kind]
    const error = { name: 'RecoveryConflictError', code: 'RECOVERY_CONFLICT', paths: [path], message: `RECOVERY_CONFLICT ${path}: ${detail}` }
    const original = await readFile(journalPath)
    await expect(inspectPendingTransaction(scope)).rejects.toMatchObject(error)
    await expect(recoverPendingTransaction(scope)).rejects.toMatchObject(error)
    expect(await readFile(journalPath)).toEqual(original)
    expect(await readFile(path, 'utf8')).toBe('edit')
  })

  it('distinguishes matching, foreign and ambiguous guard ownership during inspection', async () => {
    const { file, journal, scope } = await fixture('old', 'new', 'old', 'prepared')
    const guard = writeResourceGuardPath(file)
    await mkdir(guard)
    const owner = journal.owner
    const record = join(guard, `${owner.pid}-${owner.token}.owner`)
    await writeFile(record, JSON.stringify(owner))
    expect(await inspectPendingTransaction(scope)).toMatchObject({ ownerStatus: 'guarded', guards: [{ resource: file, owner, state: 'guarded' }] })
    const foreign = { ...owner, startedAt: '2000-01-01T00:00:00.000Z' }
    await writeFile(record, JSON.stringify(foreign))
    expect(await inspectPendingTransaction(scope)).toMatchObject({ ownerStatus: 'released', guards: [{ resource: file, owner: foreign, state: 'guarded' }] })
    await writeFile(join(guard, 'second.owner'), '{}')
    expect(await inspectPendingTransaction(scope)).toMatchObject({ ownerStatus: 'unknown', guards: [{ resource: file, owner: null, state: 'unknown' }] })
  })

  it('identifies an unreadable journal and permits inspection after a transient read failure', async () => {
    const { scope, journalPath } = await fixture('old', 'new', 'old', 'prepared')
    const original = await readFile(journalPath)
    const open = vi.spyOn(fs, 'open').mockRejectedValueOnce(Object.assign(new Error('Read failed'), { code: 'EIO' }))
    try {
      await expect(inspectPendingTransaction(scope)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT', paths: [journalPath],
        message: `RECOVERY_CONFLICT ${journalPath}: Recovery evidence is unreadable or unsafe` })
    } finally { open.mockRestore() }
    expect(await readFile(journalPath)).toEqual(original)
    expect(await inspectPendingTransaction(scope)).toMatchObject({ outcome: 'after' })
  })

  it('refuses a journal replaced with identical bytes between stat and open', async () => {
    const { scope, journalPath } = await fixture('old', 'new', 'old', 'prepared')
    const original = await readFile(journalPath)
    const replacement = join(root, 'replacement-journal')
    await writeFile(replacement, original)
    const openFile = fs.open.bind(fs)
    const open = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      await fs.rename(replacement, journalPath)
      return openFile(...args)
    })
    try {
      await expect(inspectPendingTransaction(scope)).rejects.toMatchObject({
        code: 'RECOVERY_CONFLICT', paths: [journalPath],
        message: `RECOVERY_CONFLICT ${journalPath}: Recovery evidence changed while opening`,
      })
    } finally { open.mockRestore() }
    expect(await readFile(journalPath)).toEqual(original)
    expect(await inspectPendingTransaction(scope)).toMatchObject({ outcome: 'after' })
  })

  it('reports unreadable and misnamed guard records as unknown ownership', async () => {
    const { file, journal, scope } = await fixture('old', 'new', 'old', 'prepared')
    const guard = writeResourceGuardPath(file)
    const unknown = { guards: [{ resource: file, owner: null, state: 'unknown' }] }
    await writeFile(guard, JSON.stringify(journal.owner))
    expect(await inspectPendingTransaction(scope)).toMatchObject(unknown)
    await rm(guard)
    await mkdir(guard)
    const record = join(guard, 'foreign.owner')
    await writeFile(record, JSON.stringify(journal.owner))
    expect(await inspectPendingTransaction(scope)).toMatchObject(unknown)
    await writeFile(record, '{')
    expect(await inspectPendingTransaction(scope)).toMatchObject(unknown)
  })

  it('closes the journal handle when snapshot reading fails', async () => {
    const { scope, journalPath } = await fixture('old', 'new', 'old', 'prepared')
    const writeOnly = await fs.open(journalPath, constants.O_WRONLY)
    const open = vi.spyOn(fs, 'open').mockResolvedValueOnce(writeOnly)
    try {
      await expect(inspectPendingTransaction(scope)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT', paths: [journalPath] })
      await expect(writeOnly.stat()).rejects.toMatchObject({ code: 'EBADF' })
    } finally {
      open.mockRestore()
      await writeOnly.close()
    }
  })

  it('closes the staged journal handle when writing fails', async () => {
    const { journal, journalPath } = await fixture('old', 'new', 'old', 'prepared')
    const openFile = fs.open.bind(fs)
    let stage: FileHandle | undefined
    const open = vi.spyOn(fs, 'open').mockImplementationOnce(async file => {
      stage = await openFile(file, constants.O_CREAT | constants.O_EXCL | constants.O_RDONLY)
      return stage
    })
    try {
      await expect(persistTransactionJournal(journalPath, journal)).rejects.toMatchObject({ code: 'EBADF' })
      expect(stage).toBeDefined()
      await expect(stage!.stat()).rejects.toMatchObject({ code: 'EBADF' })
    } finally {
      open.mockRestore()
      await stage?.close()
    }
  })

  it('identifies a stage replaced by a directory and preserves the transaction for recovery', async () => {
    const { scope, file, journalPath, resource } = await fixture('old', null, 'old', 'prepared')
    await mkdir(resource.stagedPath)
    const original = await readFile(journalPath)
    await expect(recoverPendingTransaction(scope)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT', paths: [resource.stagedPath],
      message: `RECOVERY_CONFLICT ${resource.stagedPath}: Recovery evidence must be a canonical regular file` })
    expect(await readFile(journalPath)).toEqual(original)
    expect(await readFile(file, 'utf8')).toBe('old')
    expect((await fs.lstat(resource.stagedPath)).isDirectory()).toBe(true)
  })
})


describe('recovery decision persistence', () => {
  it('records the chosen direction on replacement and persists the committed state before cleanup', async () => {
    const { file, scope, journalPath, journal, resource } = await fixture('old', 'new', 'old', 'committing')
    const interrupted = new Error('Interrupted before cleanup')
    await withWriteResources([file], async lease => {
      await persistTransactionJournal(journalPath, { ...journal, owner: lease.owner })
      const checkpoints: string[] = []
      await expect(recoverPendingTransaction({ ...scope, lease, barrier: async (point, record) => {
        checkpoints.push(point)
        const durable = JSON.parse(await readFile(journalPath, 'utf8'))
        expect(durable).toEqual(record)
        expect(durable).toMatchObject({ owner: lease.owner, recovery: 'after',
          state: point === 'before-cleanup' ? 'committed' : 'committing',
          resources: [{ path: file, replaced: point === 'before-cleanup' }] })
        expect(await readFile(file, 'utf8')).toBe('new')
        expect(await readFile(resource.backupPath, 'utf8')).toBe('old')
        if (point === 'before-cleanup') throw interrupted
      } })).rejects.toBe(interrupted)
      expect(checkpoints).toEqual(['after-replace', 'before-cleanup'])
    })
    expect(await inspectPendingTransaction(scope)).toMatchObject({ outcome: 'after', ownerStatus: 'released', journal: { state: 'committed' } })
    expect(await recoverPendingTransaction(scope)).toMatchObject({ recovered: true, outcome: 'after' })
    await expect(readFile(resource.backupPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await inspectPendingTransaction(scope)).toBeNull()
    expect(await readFile(file, 'utf8')).toBe('new')
  })

  it('keeps an interrupted rollback decision when a valid forward stage becomes available again', async () => {
    const { file, scope, journalPath, resource } = await fixture('new', null, 'old', 'committing', 'before')
    const interrupted = new Error('Interrupted after restoration')
    await withWriteResources([file], async lease => {
      await expect(recoverPendingTransaction({ ...scope, lease, barrier: async point => {
        expect(point).toBe('after-replace')
        expect(JSON.parse(await readFile(journalPath, 'utf8'))).toMatchObject({ owner: lease.owner, state: 'committing', recovery: 'before' })
        throw interrupted
      } })).rejects.toBe(interrupted)
    })
    expect(await readFile(file, 'utf8')).toBe('old')
    await writeFile(resource.stagedPath, 'new')
    expect(await inspectPendingTransaction(scope)).toMatchObject({ outcome: 'before' })
    expect(await recoverPendingTransaction(scope)).toMatchObject({ recovered: true, outcome: 'before' })
    expect(await readFile(file, 'utf8')).toBe('old')
    await expect(readFile(resource.stagedPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await inspectPendingTransaction(scope)).toBeNull()
  })

  it('removes a newly created destination on rollback and keeps its valid stage until cleanup', async () => {
    const { file, journalPath, journal, scope, resource } = await fixture('new', 'new', null, 'committing', 'before')
    await persistTransactionJournal(journalPath, { ...journal, resources: [{ ...resource, beforeHash: null, backupPath: null }] })
    const checkpoints: string[] = []
    const result = await recoverPendingTransaction({ ...scope, barrier: async point => {
      checkpoints.push(point)
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(resource.stagedPath, 'utf8')).toBe('new')
    } })
    expect(checkpoints).toEqual(['after-replace', 'before-cleanup'])
    expect(result).toMatchObject({ recovered: true, outcome: 'before' })
    await expect(readFile(resource.stagedPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await inspectPendingTransaction(scope)).toBeNull()
  })

  it.each([
    ['old', 'after', 'committing'],
    ['new', 'before', 'committing'],
    ['old', undefined, 'committed'],
    ['new', 'before', 'committed'],
  ] as const)('reports the evidence for an impossible %s / %s / %s decision', async (current, direction, phase) => {
    const { file, journalPath, resource, scope } = await fixture(current, null, null, phase, direction)
    const paths = phase === 'committed' ? [file] : [file, resource.stagedPath, resource.backupPath]
    const detail = phase === 'committed' ? 'Committed transaction has changed destinations' : 'Required recovery data is missing'
    const original = await readFile(journalPath)
    await expect(recoverPendingTransaction(scope)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT', paths, message: `RECOVERY_CONFLICT ${paths.join(', ')}: ${detail}` })
    expect(await readFile(journalPath)).toEqual(original)
    expect(await readFile(file, 'utf8')).toBe(current)
  })

  it.each([
    ['new', 'committed', undefined, 'after'],
    ['new', 'committed', 'after', 'after'],
    ['old', 'committing', 'before', 'before'],
  ] as const)('keeps completed %s / %s / %s evidence intact when only cleanup remains', async (current, state, direction, outcome) => {
    const { file, scope, journal, journalPath } = await fixture(current, null, 'old', state, direction)
    await withWriteResources([file], async lease => {
      const reordered = Object.fromEntries(Object.entries(lease.owner).reverse())
      const bytes = JSON.stringify({ ...journal, owner: reordered })
      await writeFile(journalPath, bytes)
      const persist = vi.spyOn(fs, 'rename')
      try {
        const result = await recoverPendingTransaction({ ...scope, lease, barrier: async (point) => {
          expect(point).toBe('before-cleanup')
          expect(await readFile(journalPath, 'utf8')).toBe(bytes)
        } })
        expect(result).toEqual({ recovered: true, outcome, revision: null })
        expect(persist).not.toHaveBeenCalled()
      } finally { persist.mockRestore() }
    })
  })

  it.each(['destination', 'stage', 'backup', 'journal'] as const)('halts cleanup after a change to the %s', async kind => {
    const { file, journalPath, resource, scope } = await fixture('new', 'new', 'old', 'committed')
    const modified = { destination: file, stage: resource.stagedPath, backup: resource.backupPath, journal: journalPath }[kind]
    const expected = kind === 'journal' ? { paths: [journalPath], detail: 'Transaction journal changed' }
      : { paths: [file], detail: 'Recovery evidence changed' }
    await expect(recoverPendingTransaction({ ...scope, barrier: async point => {
      expect(point).toBe('before-cleanup')
      if (kind === 'journal') await writeFile(modified, '{}')
      else if (kind === 'destination') await writeFile(file, 'old')
      else await rm(modified)
    } })).rejects.toMatchObject({ paths: expected.paths, message: `RECOVERY_CONFLICT ${expected.paths.join(', ')}: ${expected.detail}` })
    expect(await readFile(journalPath, 'utf8')).toBeTruthy()
    if (kind !== 'backup') expect(await readFile(resource.backupPath, 'utf8')).toBe('old')
  })
})

describe('recovery cleanup boundaries', () => {
  it.each(['backup', 'journal'] as const)('preserves the %s if its bytes change as an earlier artifact is removed', async which => {
    const { file, resource, journalPath, scope } = await fixture('new', 'new', 'old', 'committed')
    const changed = which === 'backup' ? resource.backupPath : journalPath
    const unlink = fs.unlink.bind(fs)
    const monitor = vi.spyOn(fs, 'unlink').mockImplementation(async path => {
      if (path === resource.stagedPath) await writeFile(changed, 'written during cleanup')
      await unlink(path)
    })
    try {
      const detail = which === 'backup' ? 'Recovery artifact changed before cleanup' : 'Transaction journal changed before cleanup'
      await expect(recoverPendingTransaction(scope)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT', paths: [changed],
        message: `RECOVERY_CONFLICT ${changed}: ${detail}` })
      expect(await readFile(file, 'utf8')).toBe('new')
      expect(await readFile(changed, 'utf8')).toBe('written during cleanup')
    } finally { monitor.mockRestore() }
  })

  it('rejects a journal for another standalone resource or locale', async () => {
    const { file, scope, journal, journalPath, resource } = await fixture('old', 'new', 'old', 'prepared')
    const other = join(root, 'other.json')
    for (const invalid of [
      { ...journal, locale: 'de' },
      { ...journal, resources: [{ ...resource, path: other, stagedPath: transactionArtifactPath(other, journal.id, 'stage'), backupPath: transactionArtifactPath(other, journal.id, 'backup') }] },
    ]) {
      const bytes = JSON.stringify(invalid)
      await writeFile(journalPath, bytes)
      await expect(inspectPendingTransaction(scope)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT', paths: [journalPath, invalid.resources[0]!.path] })
      expect(await readFile(journalPath, 'utf8')).toBe(bytes)
      expect(await readFile(file, 'utf8')).toBe('old')
    }
  })

  it('rejects inconsistent planned anchors or resource sets while the journal is absent', async () => {
    const a = join(root, 'a')
    const b = join(root, 'b')
    for (const scope of [
      { anchor: a, projectLockPath: null, resources: [a, b] },
      { anchor: a, projectLockPath: null, resources: [b] },
      { anchor: a, projectLockPath: b, resources: [a, b] },
      { anchor: a, projectLockPath: a, resources: [a, b, b] },
    ]) {
      const paths = [a, ...scope.resources]
      await expect(inspectPendingTransaction(scope)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT', paths,
        message: `RECOVERY_CONFLICT ${paths.join(', ')}: Invalid recovery resource scope` })
    }
  })
})


it('preserves the prior journal and removes its temporary file on a failed journal update', async () => {
  const { journal, journalPath } = await fixture('old', 'new', 'old', 'prepared')
  const original = await readFile(journalPath)
  const files = await fs.readdir(root)
  const next = { ...journal, state: 'committing' } as const
  const failure = new Error('rename failed')
  const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(failure)
  try {
    await expect(persistTransactionJournal(journalPath, next)).rejects.toBe(failure)
    expect(await fs.readdir(root)).toEqual(files)
    expect(await readFile(journalPath)).toEqual(original)
  } finally { rename.mockRestore() }
  await persistTransactionJournal(journalPath, next)
  expect(JSON.parse(await readFile(journalPath, 'utf8'))).toEqual(next)
  expect(await fs.readdir(root)).toEqual(files)
})
