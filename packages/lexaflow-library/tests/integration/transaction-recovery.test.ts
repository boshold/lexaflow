import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withWriteResources, writeResourceGuardPath } from '../../src/lock/coordinator.js'
import { inspectPendingTransaction, recoverPendingTransaction } from '../../src/lock/recovery.js'
import { commitGroupTransaction, transactionArtifactPath, transactionJournalPath, TransactionJournalSchema, withTransactionJournalMutation, type GroupTransactionPlan, type TransactionBarrier, type TransactionJournal } from '../../src/lock/transaction.js'
import { emptyGroupLock, parseGroupLock, serializeGroupLock, withGroupTarget } from '../../src/lock/v8-codec.js'

let root: string
let bundleRoot: string | undefined
let driver: Promise<string> | undefined
const children: ChildProcess[] = []
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

async function buildDriver(): Promise<string> {
  const { build } = await import('tsdown')
  bundleRoot = await fs.mkdtemp(path.join(process.cwd(), '.recovery-driver-'))
  await build({ config: false, entry: [fileURLToPath(new URL('../../src/lock/transaction.ts', import.meta.url))],
    outDir: bundleRoot, format: 'esm', dts: false, fixedExtension: false, logLevel: 'silent' })
  return pathToFileURL(path.join(bundleRoot, 'transaction.js')).href
}
afterAll(async () => { if (bundleRoot) await fs.rm(bundleRoot, { recursive: true, force: true }) })
beforeEach(async () => { root = await fs.mkdtemp(path.join(process.cwd(), '.transaction-recovery-')) })
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(children.splice(0).map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }))
  await fs.rm(root, { recursive: true, force: true })
})

async function snapshot(file: string) {
  try { return { file, hash: hash(await fs.readFile(file)) } }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { file, hash: null }
    throw error
  }
}
async function projectFixture(options: { absent?: boolean; sourceOnly?: boolean } = {}) {
  const first = path.join(root, 'en-first.json')
  const second = path.join(root, 'en-second.json')
  const lock = path.join(root, 'lexaflow.lock.json')
  const before = ['{"greeting":"Old"}\n', '{"items":["Old first","Old second"]}\n']
  const after = ['{"greeting":"New"}\n', '{"items":["New first","New second","New third"]}\n']
  if (!options.absent) {
    await fs.writeFile(first, before[0]!)
    await fs.writeFile(second, before[1]!)
  }
  const target = { valueHash: hash('Bonjour'), inputHash: hash('previous'), origin: 'human' as const }
  const previous = { ...withGroupTarget(emptyGroupLock(), JSON.stringify(['', ['previous']]), 'fr', target), revision: 4 }
  await fs.writeFile(lock, serializeGroupLock(previous))
  const plan: GroupTransactionPlan = {
    locale: options.sourceOnly ? null : 'en', sources: [],
    outputs: [
      { kind: 'authoring', snapshot: await snapshot(first), bytes: after[0]! },
      { kind: 'authoring', snapshot: await snapshot(second), bytes: after[1]! },
    ],
    project: { snapshot: await snapshot(lock), expectedRevision: 4 },
  }
  return { first, second, lock, before, after, previous, plan,
    request: { anchor: lock, projectLockPath: lock, resources: [first, second, lock] } }
}
async function standaloneFixture(absent = false) {
  const file = path.join(root, 'authoring.json')
  if (!absent) await fs.writeFile(file, '{"source":"Before"}\n')
  const plan: GroupTransactionPlan = { locale: null, sources: [], project: null,
    outputs: [{ kind: 'authoring', snapshot: await snapshot(file), bytes: '{"source":"After"}\n' }] }
  return { file, plan, request: { anchor: file, projectLockPath: null, resources: [file] } }
}
async function readJournal(anchor: string): Promise<TransactionJournal> {
  return TransactionJournalSchema.parse(JSON.parse(await fs.readFile(transactionJournalPath(anchor), 'utf8')))
}
async function captureEvidence(anchor: string) {
  const journal = await readJournal(anchor)
  const files = [transactionJournalPath(anchor), ...journal.resources.flatMap(resource =>
    [resource.path, resource.stagedPath, ...(resource.backupPath === null ? [] : [resource.backupPath])])]
  return Promise.all(files.map(snapshot))
}

async function interrupt(plan: GroupTransactionPlan, point: TransactionBarrier, replaced = 0) {
  const sentinel = new Error('fixture interruption')
  await expect(commitGroupTransaction({ ...plan, barrier: (event, journal) => {
    if (event === point && (point !== 'after-replace' || journal.resources.filter(resource => resource.replaced).length === replaced)) throw sentinel
  } })).rejects.toBe(sentinel)
}
async function crashWriter(plan: GroupTransactionPlan, point: TransactionBarrier, replaced: number) {
  const serializablePlan = { ...plan, outputs: plan.outputs.map(output => {
    if (output.kind !== 'authoring') throw new Error('Child fixture expects authoring bytes')
    return output
  }) }
  const script = `
    import { commitGroupTransaction } from ${JSON.stringify(await (driver ??= buildDriver()))};
    process.on('message', () => {});
    try {
      await commitGroupTransaction({ ...${JSON.stringify(serializablePlan)}, barrier: async (event, journal) => {
        if (event === ${JSON.stringify(point)} && (event !== 'after-replace' || journal.resources.filter(resource => resource.replaced).length === ${replaced})) {
          process.send('barrier');
          await new Promise(() => {});
        }
      }});
      process.send('unexpected-completion');
    } catch (error) { process.send('error:' + error.stack); }
    process.disconnect();
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  children.push(child)
  let stderr = ''
  child.stderr?.on('data', chunk => { stderr += String(chunk) })
  const ready = new Promise<void>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); child.off('message', onMessage); child.off('exit', onExit); child.off('error', onError) }
    const onMessage = (message: unknown) => {
      cleanup()
      if (message === 'barrier') resolve()
      else reject(new Error(`Unexpected child message: ${String(message)}; ${stderr}`))
    }
    const onExit = () => { cleanup(); reject(new Error(`Child exited before barrier: ${stderr}`)) }
    const onError = (error: Error) => { cleanup(); reject(error) }
    const timer = setTimeout(() => { cleanup(); reject(new Error(`Child barrier timeout: ${stderr}`)) }, 12000)
    child.on('message', onMessage); child.on('exit', onExit); child.on('error', onError)
  })
  return { child, ready }
}
async function childCommitCode(file: string): Promise<string> {
  const script = `
    import { promises as fs } from 'node:fs';
    import { createHash } from 'node:crypto';
    import { commitGroupTransaction } from ${JSON.stringify(await (driver ??= buildDriver()))};
    const file = ${JSON.stringify(file)};
    const before = await fs.readFile(file);
    try {
      await commitGroupTransaction({ locale: null, sources: [], project: null,
        outputs: [{ kind: 'authoring', snapshot: { file, hash: createHash('sha256').update(before).digest('hex') }, bytes: 'child replacement' }] });
      process.send('unexpected-completion');
    } catch (error) { process.send(error.code ?? String(error)); }
    process.disconnect();
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  children.push(child)
  let stderr = ''
  child.stderr?.on('data', chunk => { stderr += String(chunk) })
  const result = await new Promise<string>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); child.off('message', onMessage); child.off('exit', onExit); child.off('error', onError) }
    const onMessage = (message: unknown) => {
      cleanup()
      if (typeof message === 'string') resolve(message)
      else reject(new Error(`Unexpected child result: ${String(message)}`))
    }
    const onExit = () => { cleanup(); reject(new Error(`Child exited without result: ${stderr}`)) }
    const onError = (error: Error) => { cleanup(); reject(error) }
    const timer = setTimeout(() => { cleanup(); reject(new Error(`Child result timeout: ${stderr}`)) }, 12000)
    child.on('message', onMessage); child.on('exit', onExit); child.on('error', onError)
  })
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve, reject) => {
      const onExit = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => {
        child.off('exit', onExit)
        reject(new Error('Child did not exit after reporting its result'))
      }, 12000)
      child.once('exit', onExit)
    })
  }
  expect(child.exitCode).toBe(0)
  return result
}

async function killAtBarrier(pending: ReturnType<typeof crashWriter>) {
  const writer = await pending
  await writer.ready
  const exited = once(writer.child, 'exit')
  writer.child.kill('SIGKILL')
  const [, signal] = await exited
  expect(signal).toBe('SIGKILL')
}
async function expectNoJournal(anchor: string) {
  await expect(fs.readFile(transactionJournalPath(anchor))).rejects.toMatchObject({ code: 'ENOENT' })
}

const crashPoints: [TransactionBarrier, number][] = [['prepared', 0], ['after-replace', 1], ['after-replace', 2], ['after-replace', 3], ['committed', 0]]

describe('local process-crash transaction recovery', () => {
  it.each(crashPoints)('recovers SIGKILL at %s/%s without repeating revision or losing an earlier locale', async (point, count) => {
    const fixture = await projectFixture()
    await killAtBarrier(crashWriter(fixture.plan, point, count))
    expect(await readJournal(fixture.lock)).toMatchObject({ beforeRevision: 4, afterRevision: 5 })
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ recovered: true, outcome: 'after', revision: 5 })
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.after[0])
    expect(JSON.parse(await fs.readFile(fixture.second, 'utf8'))).toEqual({ items: ['New first', 'New second', 'New third'] })
    const lock = parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock)
    expect(lock).toEqual({ ...fixture.previous, revision: 5 })
    await expectNoJournal(fixture.lock)
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ recovered: false, outcome: 'none' })
    expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock).revision).toBe(5)
  })

  it('recovers source-only outputs and consumes an already-held lease', async () => {
    const fixture = await projectFixture({ sourceOnly: true, absent: true })
    await interrupt(fixture.plan, 'after-replace', 1)
    await withWriteResources(fixture.request.resources, async lease => {
      expect(await recoverPendingTransaction({ ...fixture.request, lease })).toMatchObject({ outcome: 'after', revision: 5 })
      expect(await fs.readdir(writeResourceGuardPath(fixture.lock))).toEqual([`${lease.owner.pid}-${lease.owner.token}.owner`])
    })
    expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock)).toEqual({ ...fixture.previous, revision: 5 })
  })

  it('recovers within the original active lease after a failed commit', async () => {
    const fixture = await projectFixture()
    await withWriteResources(fixture.request.resources, async lease => {
      await interrupt({ ...fixture.plan, lease }, 'prepared')
      expect((await inspectPendingTransaction(fixture.request))?.ownerStatus).toBe('guarded')
      expect(await recoverPendingTransaction({ ...fixture.request, lease })).toMatchObject({ outcome: 'after', revision: 5 })
      expect(await fs.readdir(writeResourceGuardPath(fixture.lock))).toEqual([`${lease.owner.pid}-${lease.owner.token}.owner`])
    })
    await expectNoJournal(fixture.lock)
  })

  it('rejects a concurrent commit sharing the active lease and journal', async () => {
    const fixture = await projectFixture()
    await withWriteResources(fixture.request.resources, async lease => {
      const paused = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const running = commitGroupTransaction({ ...fixture.plan, lease, barrier: async point => {
        if (point === 'prepared') { paused.resolve(); await resume.promise }
      } })
      await paused.promise
      try {
        const evidence = await captureEvidence(fixture.lock)
        await expect(commitGroupTransaction({ ...fixture.plan, lease })).rejects.toMatchObject({ code: 'TRANSACTION_BUSY' })
        expect(await captureEvidence(fixture.lock)).toEqual(evidence)
      } finally {
        resume.resolve()
        expect(await running).toMatchObject({ changed: true, revision: 5 })
      }
    })
    await expectNoJournal(fixture.lock)
  })

  it('rejects an overlapping standalone commit with a different journal anchor', async () => {
    const fixture = await projectFixture()
    await withWriteResources(fixture.request.resources, async lease => {
      const paused = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const running = commitGroupTransaction({ ...fixture.plan, lease, barrier: async point => {
        if (point === 'prepared') { paused.resolve(); await resume.promise }
      } })
      await paused.promise
      try {
        const evidence = await captureEvidence(fixture.lock)
        await expect(commitGroupTransaction({ locale: null, sources: [], project: null, lease,
          outputs: [{ kind: 'authoring', snapshot: await snapshot(fixture.first), bytes: '{"greeting":"Concurrent"}\n' }],
        })).rejects.toMatchObject({ code: 'TRANSACTION_BUSY' })
        expect(await captureEvidence(fixture.lock)).toEqual(evidence)
        await expectNoJournal(fixture.first)
      } finally {
        resume.resolve()
        expect(await running).toMatchObject({ changed: true, revision: 5 })
      }
    })
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.after[0])
    await expectNoJournal(fixture.lock)
    await expectNoJournal(fixture.first)
  })

  it('rejects recovery sharing the lease of a paused live commit', async () => {
    const fixture = await projectFixture()
    await withWriteResources(fixture.request.resources, async lease => {
      const paused = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const running = commitGroupTransaction({ ...fixture.plan, lease, barrier: async point => {
        if (point === 'prepared') { paused.resolve(); await resume.promise }
      } })
      await paused.promise
      try {
        const evidence = await captureEvidence(fixture.lock)
        await expect(recoverPendingTransaction({ ...fixture.request, lease })).rejects.toMatchObject({ code: 'TRANSACTION_BUSY' })
        expect(await captureEvidence(fixture.lock)).toEqual(evidence)
      } finally {
        resume.resolve()
        expect(await running).toMatchObject({ changed: true, revision: 5 })
      }
    })
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.after[0])
    await expectNoJournal(fixture.lock)
  })

  it('rejects concurrent recovery and exposes the current recovery lease owner', async () => {
    const fixture = await projectFixture()
    await interrupt(fixture.plan, 'prepared')
    const originalOwner = (await readJournal(fixture.lock)).owner
    await withWriteResources(fixture.request.resources, async lease => {
      const paused = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      let waiting = false
      const running = recoverPendingTransaction({ ...fixture.request, lease, barrier: async point => {
        if (point === 'after-replace' && !waiting) {
          waiting = true
          paused.resolve()
          await resume.promise
        }
      } })
      await paused.promise
      try {
        const inspection = await inspectPendingTransaction(fixture.request)
        expect(lease.owner.token).not.toBe(originalOwner.token)
        expect(inspection).toMatchObject({ journal: { owner: lease.owner }, ownerStatus: 'guarded' })
        expect(inspection?.guards).toEqual(fixture.request.resources.map(resource => ({ resource, owner: lease.owner, state: 'guarded' })))
        const evidence = await captureEvidence(fixture.lock)
        await expect(recoverPendingTransaction({ ...fixture.request, lease })).rejects.toMatchObject({ code: 'TRANSACTION_BUSY' })
        expect(await captureEvidence(fixture.lock)).toEqual(evidence)
      } finally {
        resume.resolve()
        expect(await running).toMatchObject({ recovered: true, outcome: 'after', revision: 5 })
      }
    })
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.after[0])
    expect(await fs.readFile(fixture.second, 'utf8')).toBe(fixture.after[1])
    await expectNoJournal(fixture.lock)
  })

  it('rolls back the complete set when a required after-stage is missing', async () => {
    const fixture = await projectFixture()
    await interrupt(fixture.plan, 'after-replace', 1)
    const journal = await readJournal(fixture.lock)
    await fs.unlink(journal.resources[1]!.stagedPath)
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'before', revision: 4 })
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.before[0])
    expect(await fs.readFile(fixture.second, 'utf8')).toBe(fixture.before[1])
    expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock)).toEqual(fixture.previous)
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ recovered: false })
  })

  it('restores absence on rollback and survives another interruption during rollback', async () => {
    const fixture = await projectFixture({ absent: true })
    await interrupt(fixture.plan, 'after-replace', 2)
    const journal = await readJournal(fixture.lock)
    await fs.unlink(journal.resources[2]!.stagedPath)
    const sentinel = new Error('recovery interrupted')
    await expect(recoverPendingTransaction({ ...fixture.request, barrier: point => {
      if (point === 'after-replace') throw sentinel
    } })).rejects.toBe(sentinel)
    expect((await readJournal(fixture.lock)).recovery).toBe('before')
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'before', revision: 4 })
    await expect(fs.readFile(fixture.first)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(fixture.second)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock)).toEqual(fixture.previous)
  })

  it('restarts a partially finished forward recovery', async () => {
    const fixture = await projectFixture()
    await interrupt(fixture.plan, 'prepared')
    const sentinel = new Error('recovery interrupted')
    await expect(recoverPendingTransaction({ ...fixture.request, barrier: point => {
      if (point === 'after-replace') throw sentinel
    } })).rejects.toBe(sentinel)
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'after', revision: 5 })
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.after[0])
    expect(await fs.readFile(fixture.second, 'utf8')).toBe(fixture.after[1])
  })

  it('preserves every path when both forward stage and critical rollback backup are missing', async () => {
    const fixture = await projectFixture()
    await interrupt(fixture.plan, 'after-replace', 1)
    const journal = await readJournal(fixture.lock)
    await fs.unlink(journal.resources[0]!.backupPath!)
    await fs.unlink(journal.resources[1]!.stagedPath)
    await expect(recoverPendingTransaction(fixture.request)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.after[0])
    expect(await fs.readFile(fixture.second, 'utf8')).toBe(fixture.before[1])
    expect(await readJournal(fixture.lock)).toEqual(journal)
  })

  it.each(['current', 'stage', 'backup'] as const)('preserves external %s edits and all evidence before any recovery mutation', async which => {
    const fixture = await projectFixture()
    await interrupt(fixture.plan, 'after-replace', 1)
    const journal = await readJournal(fixture.lock)
    const resource = journal.resources[1]!
    const file = which === 'current' ? resource.path : which === 'stage' ? resource.stagedPath : resource.backupPath!
    await fs.writeFile(file, 'unrelated external edit')
    await expect(recoverPendingTransaction(fixture.request)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT', paths: expect.arrayContaining([file]) })
    expect(await fs.readFile(file, 'utf8')).toBe('unrelated external edit')
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.after[0])
    expect(await readJournal(fixture.lock)).toEqual(journal)
  })

  it('does not roll a committed transaction back when an output has reverted', async () => {
    const fixture = await projectFixture()
    await interrupt(fixture.plan, 'committed')
    await fs.writeFile(fixture.first, fixture.before[0]!)
    await expect(recoverPendingTransaction(fixture.request)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.before[0])
    expect((await readJournal(fixture.lock)).state).toBe('committed')
    expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock).revision).toBe(5)
  })

  it('leaves a retryable journal after cleanup failure and preserves another transaction artifacts', async () => {
    const fixture = await projectFixture()
    await interrupt(fixture.plan, 'committed')
    const journal = await readJournal(fixture.lock)
    const otherStage = transactionArtifactPath(fixture.first, randomUUID(), 'stage')
    await fs.writeFile(otherStage, 'other transaction')
    const unlink = fs.unlink.bind(fs)
    vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      if (String(file) === journal.resources[1]!.backupPath) throw new Error('fixture cleanup failure')
      await unlink(file)
    })
    await expect(recoverPendingTransaction(fixture.request)).rejects.toThrow('fixture cleanup failure')
    expect(await readJournal(fixture.lock)).toMatchObject({ state: 'committed' })
    vi.restoreAllMocks()
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'after', revision: 5 })
    expect(await fs.readFile(otherStage, 'utf8')).toBe('other transaction')
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'none' })
  })

  it('exposes released owner tokens even while the original process is alive', async () => {
    const fixture = await projectFixture()
    await interrupt(fixture.plan, 'prepared')
    const journalBytes = await fs.readFile(transactionJournalPath(fixture.lock))
    const inspection = await inspectPendingTransaction(fixture.request)
    expect(inspection).toMatchObject({ ownerStatus: 'released', outcome: 'after', journal: { owner: { pid: process.pid } } })
    expect(await fs.readFile(transactionJournalPath(fixture.lock))).toEqual(journalBytes)
    await withWriteResources(fixture.request.resources, async lease => {
      expect((await inspectPendingTransaction(fixture.request))?.ownerStatus).toBe('released')
      await recoverPendingTransaction({ ...fixture.request, lease })
    })
  })

  it('reports unknown ownership when only one resource has an ambiguous guard', async () => {
    const f = await projectFixture()
    await interrupt(f.plan, 'prepared')
    await fs.mkdir(writeResourceGuardPath(f.first))
    const inspection = await inspectPendingTransaction(f.request)
    expect(inspection?.ownerStatus).toBe('unknown')
    expect(inspection?.guards.map(({ state }) => state).sort()).toEqual(['released', 'released', 'unknown'])
  })

  it('classifies a live journal owner by matching guard tokens', async () => {
    const fixture = await projectFixture()
    const child = await crashWriter(fixture.plan, 'prepared', 0)
    await child.ready
    expect((await inspectPendingTransaction(fixture.request))?.ownerStatus).toBe('guarded')
    const exited = once(child.child, 'exit')
    child.child.kill('SIGKILL')
    await exited
    await recoverPendingTransaction(fixture.request)
  })

  it('never replaces a destination edited externally while an earlier resource was replaced', async () => {
    const fixture = await projectFixture()
    await expect(commitGroupTransaction({ ...fixture.plan, barrier: async (point, journal) => {
      if (point === 'after-replace' && journal.resources.filter(resource => resource.replaced).length === 1) await fs.writeFile(fixture.second, 'external edit')
    } })).rejects.toMatchObject({ code: 'OUTPUT_CHANGED' })
    expect(await fs.readFile(fixture.second, 'utf8')).toBe('external edit')
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.after[0])
  })

  it('recovers a project journal naming resources outside the current scope under extra guards', async () => {
    const fixture = await projectFixture()
    await interrupt(fixture.plan, 'after-replace', 1)
    expect(await recoverPendingTransaction({ ...fixture.request, resources: [fixture.lock] })).toMatchObject({ recovered: true, outcome: 'after', revision: 5 })
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.after[0])
    expect(await fs.readFile(fixture.second, 'utf8')).toBe(fixture.after[1])
    expect((await fs.readdir(root)).sort()).toEqual(['en-first.json', 'en-second.json', 'lexaflow.lock.json'])
  })

  it.each(['anchor', 'lock', 'artifact', 'duplicate', 'symlink'] as const)('rejects unsafe %s ownership without touching evidence', async which => {
    const fixture = await projectFixture()
    await interrupt(fixture.plan, 'prepared')
    const journal = await readJournal(fixture.lock)
    let request = fixture.request
    if (which === 'anchor') request = { ...request, anchor: fixture.first }
    if (which === 'lock') request = { ...request, projectLockPath: fixture.first }
    if (which === 'artifact') journal.resources[0]!.stagedPath = path.join(root, 'unrelated.stage')
    if (which === 'duplicate') journal.resources.push(journal.resources[0]!)
    if (which === 'symlink') {
      const artifact = journal.resources[0]!.stagedPath
      const target = path.join(root, 'outside-artifact')
      await fs.rename(artifact, target)
      await fs.symlink(target, artifact)
    }
    if (which === 'artifact' || which === 'duplicate') await fs.writeFile(transactionJournalPath(fixture.lock), JSON.stringify(journal))
    const before = await fs.readFile(transactionJournalPath(fixture.lock))
    await expect(recoverPendingTransaction(request)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
    expect(await fs.readFile(transactionJournalPath(fixture.lock))).toEqual(before)
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.before[0])
  })
})

describe('destination-only import recovery', () => {
  it.each([['prepared', 0], ['after-replace', 1], ['committed', 0]] satisfies [TransactionBarrier, number][])('recovers SIGKILL at %s/%s without creating project state', async (point, count) => {
    const fixture = await standaloneFixture(true)
    await killAtBarrier(crashWriter(fixture.plan, point, count))
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ recovered: true, outcome: 'after', revision: null })
    expect(await fs.readFile(fixture.file, 'utf8')).toBe('{"source":"After"}\n')
    expect(await fs.readdir(root)).toEqual(['authoring.json'])
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'none', revision: null })
  })

  it('preserves externally edited destinations and retains its journal', async () => {
    const fixture = await standaloneFixture()
    await interrupt(fixture.plan, 'prepared')
    await fs.writeFile(fixture.file, 'external authoring edit')
    await expect(recoverPendingTransaction(fixture.request)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
    expect(await fs.readFile(fixture.file, 'utf8')).toBe('external authoring edit')
    expect((await readJournal(fixture.file)).projectLockPath).toBeNull()
  })

  it('retains standalone original-snapshot CAS without inventing a lock', async () => {
    const fixture = await standaloneFixture()
    await fs.writeFile(fixture.file, 'external authoring edit')
    await expect(commitGroupTransaction(fixture.plan)).rejects.toMatchObject({ code: 'OUTPUT_CHANGED' })
    expect(await fs.readdir(root)).toEqual(['authoring.json'])
    expect(await fs.readFile(fixture.file, 'utf8')).toBe('external authoring edit')
  })

  it('refuses a destination-only journal containing any extra resource', async () => {
    const fixture = await standaloneFixture()
    await interrupt(fixture.plan, 'prepared')
    const journal = await readJournal(fixture.file)
    const extra = path.join(root, 'not-owned.json')
    await fs.writeFile(extra, 'external file')
    journal.resources.push({ path: extra, beforeHash: null, afterHash: hash('extra'), backupPath: null,
      stagedPath: transactionArtifactPath(extra, journal.id, 'stage'), replaced: false })
    await fs.writeFile(transactionJournalPath(fixture.file), JSON.stringify(journal))
    await expect(recoverPendingTransaction({ ...fixture.request, resources: [fixture.file, extra] })).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
    expect(await fs.readFile(extra, 'utf8')).toBe('external file')
    expect(await fs.readFile(fixture.file, 'utf8')).toBe('{"source":"Before"}\n')
  })
})

describe('reserved transaction resource paths', () => {
  const id = '12345678-1234-4234-8234-123456789abc'
  const reservedNames = [
    'output.lexaflow-transaction.json',
    `output.lexaflow-transaction.json.${id}.stage`,
    `output.lexaflow-${id}.stage`,
    `output.lexaflow-${id}.backup`,
    'output.lexaflow-write',
    `output.lexaflow-write.${id}.stage`,
  ]

  it.each(reservedNames.flatMap(name => [name, path.join(name, 'nested.json')]))('rejects reserved output and lock resource %s before mutation', async name => {
    const file = path.join(root, name)
    await expect(commitGroupTransaction({ locale: null, sources: [], project: null,
      outputs: [{ kind: 'authoring', snapshot: { file, hash: null }, bytes: 'replacement' }],
    })).rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
    await expect(commitGroupTransaction({ locale: null, sources: [], outputs: [],
      project: { snapshot: { file, hash: null }, expectedRevision: 0 },
    })).rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
    await expect(recoverPendingTransaction({ anchor: file, projectLockPath: null, resources: [file] })).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
    expect(await fs.readdir(root)).toEqual([])
  })

  it('rejects a normal-looking symlink resolving to a reserved destination', async () => {
    const file = path.join(root, 'normal.json')
    const target = path.join(root, reservedNames[0]!)
    await fs.writeFile(target, 'original evidence')
    await fs.symlink(target, file)
    await expect(commitGroupTransaction({ locale: null, sources: [], project: null,
      outputs: [{ kind: 'authoring', snapshot: await snapshot(file), bytes: 'replacement' }],
    })).rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
    await expect(recoverPendingTransaction({ anchor: file, projectLockPath: null, resources: [file] })).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
    expect(await fs.readFile(target, 'utf8')).toBe('original evidence')
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true)
  })

  it.each(['.lexaflow-lock.json', 'lexaflow.config.ts', 'source.lexaflow.json', 'output.lexaflow-not-a-uuid.stage',
    'output.lexaflow-not-a-uuid.backup', 'output.lexaflow-write.not-a-uuid.stage', 'output.lexaflow-transaction.json.not-a-uuid.stage'])('permits ordinary destination %s', async name => {
    const file = path.join(root, name)
    expect(await commitGroupTransaction({ locale: null, sources: [], project: null,
      outputs: [{ kind: 'authoring', snapshot: { file, hash: null }, bytes: 'ordinary content' }],
    })).toMatchObject({ changed: true, revision: null })
    expect(await fs.readFile(file, 'utf8')).toBe('ordinary content')
    expect(await fs.readdir(root)).toEqual([name])
  })

  it.each(['project', 'standalone'] as const)('rejects replacing a prepared %s journal from independent and shared leases', async kind => {
    const fixture = kind === 'project' ? await projectFixture() : await standaloneFixture()
    const forbidden = transactionJournalPath(fixture.request.anchor)
    await withWriteResources([...fixture.request.resources, forbidden], async lease => {
      const paused = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const running = commitGroupTransaction({ ...fixture.plan, lease, barrier: async point => {
        if (point === 'prepared') { paused.resolve(); await resume.promise }
      } })
      await paused.promise
      try {
        const evidence = await captureEvidence(fixture.request.anchor)
        const competing: GroupTransactionPlan = { locale: null, sources: [], project: null,
          outputs: [{ kind: 'authoring', snapshot: await snapshot(forbidden), bytes: 'replace journal' }] }
        await expect(commitGroupTransaction(competing)).rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
        await expect(commitGroupTransaction({ ...competing, lease })).rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
        expect(await childCommitCode(forbidden)).toBe('TRANSACTION_INVALID')
        expect(await captureEvidence(fixture.request.anchor)).toEqual(evidence)
        await expectNoJournal(forbidden)
      } finally {
        resume.resolve()
        expect(await running).toMatchObject({ changed: true })
      }
    })
    await expectNoJournal(fixture.request.anchor)
  })

  it('rejects a future journal as data before its owner transaction exists', async () => {
    const fixture = await standaloneFixture()
    const forbidden = transactionJournalPath(fixture.file)
    await expect(commitGroupTransaction({ locale: null, sources: [], project: null,
      outputs: [{ kind: 'authoring', snapshot: { file: forbidden, hash: null }, bytes: 'future collision' }],
    })).rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
    await expectNoJournal(fixture.file)
    await expectNoJournal(forbidden)
    expect(await commitGroupTransaction(fixture.plan)).toMatchObject({ changed: true })
    expect(await fs.readFile(fixture.file, 'utf8')).toBe('{"source":"After"}\n')
    expect(await fs.readdir(root)).toEqual(['authoring.json'])
  })

  it.each(['journal-to-data', 'data-to-journal'] as const)('reserves the union of journal and data paths: %s', async direction => {
    const data = path.join(root, 'data.json')
    const journal = transactionJournalPath(data)
    const otherJournal = transactionJournalPath(path.join(root, 'other.json'))
    const first = direction === 'journal-to-data' ? { journal, resources: [data] } : { journal: otherJournal, resources: [journal] }
    const second = direction === 'journal-to-data' ? { journal: otherJournal, resources: [journal] } : { journal, resources: [data] }
    await withTransactionJournalMutation(first.journal, first.resources, async () => {
      let entered = false
      await expect(withTransactionJournalMutation(second.journal, second.resources, async () => { entered = true })).rejects.toMatchObject({ code: 'TRANSACTION_BUSY' })
      expect(entered).toBe(false)
    })
    let entered = false
    await withTransactionJournalMutation(second.journal, second.resources, async () => { entered = true })
    expect(entered).toBe(true)
  })
})

describe('explicit project lock rebuild', () => {
  async function rebuildFixture(bytes: string | Uint8Array) {
    const lock = path.join(root, 'lexaflow.lock.json')
    await fs.writeFile(lock, bytes)
    const plan: GroupTransactionPlan = { locale: 'fr', sources: [], outputs: [], project: {
      snapshot: await snapshot(lock), expectedRevision: null, resetLock: true,
      patches: [{ id: JSON.stringify(['', ['greeting']]), target: {
        valueHash: hash('Bonjour'), inputHash: hash('Hello'), origin: 'baseline',
      } }],
    } }
    return { lock, plan, request: { anchor: lock, projectLockPath: lock, resources: [lock] } }
  }

  it.each(['{"version":7,"entries":{},"revision":900}', '{invalid', '{"version":8,"revision":99,"groups":null}'])('rebuilds explicitly without trusting unsupported revision: %s', async bytes => {
    const fixture = await rebuildFixture(bytes)
    expect(await commitGroupTransaction(fixture.plan)).toMatchObject({ changed: true, revision: 1 })
    const lock = parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock)
    expect(lock).toMatchObject({ revision: 1, groups: {
      [JSON.stringify(['', ['greeting']])]: { targets: { fr: { origin: 'baseline' } } },
    } })
    await expectNoJournal(fixture.lock)
  })

  it('requires reset permission and an untrusted expected revision', async () => {
    const fixture = await rebuildFixture('{"version":7}')
    const project = fixture.plan.project!
    await expect(commitGroupTransaction({ ...fixture.plan, project: {
      snapshot: project.snapshot, expectedRevision: 0, patches: project.patches,
    } })).rejects.toMatchObject({ code: 'LOCK_UNSUPPORTED_VERSION' })
    await expect(commitGroupTransaction({ ...fixture.plan, project: { ...project, expectedRevision: 0 } })).rejects.toMatchObject({ code: 'LOCK_CHANGED' })
    expect(await fs.readFile(fixture.lock, 'utf8')).toBe('{"version":7}')
    await expectNoJournal(fixture.lock)
  })

  it('resets valid state of the transaction locale only, without reusing old baselines or decreasing revision', async () => {
    const fixture = await projectFixture()
    expect(await commitGroupTransaction({ ...fixture.plan, outputs: [], project: {
      snapshot: fixture.plan.project!.snapshot, expectedRevision: 4, resetLock: true,
    } })).toMatchObject({ changed: false, revision: 4 })
    expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock)).toEqual(fixture.previous)
    await expect(commitGroupTransaction({ ...fixture.plan, locale: null, outputs: [], project: {
      snapshot: fixture.plan.project!.snapshot, expectedRevision: 4, resetLock: true,
    } })).rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
    expect(await commitGroupTransaction({ ...fixture.plan, locale: 'fr', outputs: [], project: {
      snapshot: fixture.plan.project!.snapshot, expectedRevision: 4, resetLock: true,
    } })).toMatchObject({ changed: true, revision: 5 })
    expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock)).toEqual({ ...emptyGroupLock(), revision: 5 })
    expect(await fs.readFile(fixture.first, 'utf8')).toBe(fixture.before[0])
  })

  it.each(['prepared', 'after-replace', 'committed'] satisfies TransactionBarrier[])('recovers a killed legacy rebuild at %s and does not repeat revision', async point => {
    const fixture = await rebuildFixture('{"version":7,"entries":{}}\n')
    await killAtBarrier(crashWriter(fixture.plan, point, point === 'after-replace' ? 1 : 0))
    expect(await readJournal(fixture.lock)).toMatchObject({ lockRebuild: true, beforeRevision: null, afterRevision: 1 })
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'after', revision: 1 })
    expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock).revision).toBe(1)
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ recovered: false })
  })

  it('restores exact invalid original bytes on rollback and can restart recovery', async () => {
    const bytes = Buffer.from([0xff, 0x00, 0x7b, 0x0a])
    const fixture = await rebuildFixture(bytes)
    await interrupt(fixture.plan, 'prepared')
    const journal = await readJournal(fixture.lock)
    await fs.unlink(journal.resources[0]!.stagedPath)
    const sentinel = new Error('recovery interrupted')
    await expect(recoverPendingTransaction({ ...fixture.request, barrier: point => {
      if (point === 'before-cleanup') throw sentinel
    } })).rejects.toBe(sentinel)
    expect((await readJournal(fixture.lock)).recovery).toBe('before')
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'before', revision: null })
    expect(await fs.readFile(fixture.lock)).toEqual(bytes)
  })

  it('retains original-byte CAS before replacing a legacy lock', async () => {
    const fixture = await rebuildFixture('{"version":6}')
    await expect(commitGroupTransaction({ ...fixture.plan, barrier: async point => {
      if (point === 'staged') await fs.writeFile(fixture.lock, 'external edit')
    } })).rejects.toMatchObject({ code: 'LOCK_CHANGED' })
    expect(await fs.readFile(fixture.lock, 'utf8')).toBe('external edit')
    await expectNoJournal(fixture.lock)
  })

  it('preserves conflicting external bytes and recovery evidence', async () => {
    const fixture = await rebuildFixture('{"version":7}')
    await interrupt(fixture.plan, 'prepared')
    await fs.writeFile(fixture.lock, 'external edit')
    const evidence = await captureEvidence(fixture.lock)
    await expect(recoverPendingTransaction(fixture.request)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
    expect(await captureEvidence(fixture.lock)).toEqual(evidence)
  })

  it('restores the raw lock backup when forward recovery is unavailable', async () => {
    const bytes = Buffer.from([0xff, 0x00, 0x7b, 0x0a])
    const fixture = await rebuildFixture(bytes)
    const output = path.join(root, 'fr.json')
    await fs.writeFile(output, '{"greeting":"Bonjour"}')
    const plan: GroupTransactionPlan = { ...fixture.plan, outputs: [{
      kind: 'authoring', snapshot: await snapshot(output), bytes: '{"greeting":"Salut"}',
    }] }
    await interrupt(plan, 'prepared')
    const journal = await readJournal(fixture.lock)
    await fs.rename(journal.resources[1]!.stagedPath, fixture.lock)
    await fs.unlink(journal.resources[0]!.stagedPath)
    expect(await recoverPendingTransaction({ ...fixture.request, resources: [output, fixture.lock] })).toMatchObject({ outcome: 'before', revision: null })
    expect(await fs.readFile(fixture.lock)).toEqual(bytes)
    expect(await fs.readFile(output, 'utf8')).toBe('{"greeting":"Bonjour"}')
  })

  it('rejects an untrusted-before marker for a valid original v8 revision', async () => {
    const fixture = await projectFixture()
    await interrupt({ ...fixture.plan, project: { ...fixture.plan.project!, resetLock: true } }, 'prepared')
    const journal = await readJournal(fixture.lock)
    await fs.writeFile(transactionJournalPath(fixture.lock), JSON.stringify({ ...journal, beforeRevision: null, afterRevision: 1 }))
    await expect(recoverPendingTransaction(fixture.request)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
    expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock).revision).toBe(4)
  })

  it('rejects missing rebuild metadata instead of bypassing revision validation', async () => {
    const fixture = await rebuildFixture('{"version":7}')
    await interrupt(fixture.plan, 'prepared')
    const journal = await readJournal(fixture.lock)
    const { lockRebuild: _, ...ordinaryJournal } = journal
    expect(TransactionJournalSchema.safeParse(ordinaryJournal).success).toBe(false)
    expect(TransactionJournalSchema.safeParse({ ...journal, lockRebuild: false }).success).toBe(false)
    expect(TransactionJournalSchema.safeParse({ ...journal, afterRevision: 900 }).success).toBe(false)
  })
})

describe('whole-lock merge transactions', () => {
  async function mergeFixture(options: { absent?: boolean; noncanonical?: boolean } = {}) {
    const lock = path.join(root, 'lexaflow.lock.json')
    const target = { valueHash: hash('Bonjour'), inputHash: hash('historical'), origin: 'human' as const }
    const previous = { ...withGroupTarget(emptyGroupLock(), JSON.stringify(['old', ['greeting']]), 'fr', target), revision: 4 }
    const merged = { ...withGroupTarget(withGroupTarget(previous, JSON.stringify(['new', ['greeting']]), 'de', target), JSON.stringify(['new', ['greeting']]), 'es', target), revision: 901 }
    const originalBytes = options.noncanonical ? JSON.stringify(previous, null, 4) + '\n\n' : serializeGroupLock(previous)
    if (!options.absent) await fs.writeFile(lock, originalBytes)
    const plan: GroupTransactionPlan = { locale: null, sources: [], outputs: [], project: {
      snapshot: await snapshot(lock), expectedRevision: options.absent ? 0 : 4, mergeLock: merged,
    } }
    return { lock, previous, merged, originalBytes, plan, request: { anchor: lock, projectLockPath: lock, resources: [lock] } }
  }

  it.each([false, true])('persists all locales and the pure merge revision with absent=%s', async absent => {
    const fixture = await mergeFixture({ absent })
    expect(await commitGroupTransaction(fixture.plan)).toMatchObject({ changed: true, revision: 901 })
    expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock)).toEqual(fixture.merged)
    expect(await fs.readdir(root)).toEqual(['lexaflow.lock.json'])
  })

  it('preserves exact no-op bytes and revision despite a higher supplied revision', async () => {
    const fixture = await mergeFixture({ noncanonical: true })
    expect(await commitGroupTransaction({ ...fixture.plan, project: { ...fixture.plan.project!, mergeLock: {
      ...fixture.previous, revision: 900,
    } } })).toEqual({ changed: false, revision: 4, journalPath: null })
    expect(await fs.readFile(fixture.lock, 'utf8')).toBe(fixture.originalBytes)
    expect(await fs.readdir(root)).toEqual(['lexaflow.lock.json'])
  })

  it.each(['prepared', 'after-replace', 'committed'] satisfies TransactionBarrier[])('recovers a killed merge at %s without repeating its revision', async point => {
    const fixture = await mergeFixture()
    await killAtBarrier(crashWriter(fixture.plan, point, point === 'after-replace' ? 1 : 0))
    expect(await readJournal(fixture.lock)).toMatchObject({ merge: true, beforeRevision: 4, afterRevision: 901, locale: null })
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'after', revision: 901 })
    expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock)).toEqual(fixture.merged)
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ recovered: false, outcome: 'none' })
  })

  it.each([false, true])('recovers an originally absent merge destination with rollback=%s', async rollback => {
    const fixture = await mergeFixture({ absent: true })
    await interrupt(fixture.plan, 'prepared')
    const journal = await readJournal(fixture.lock)
    expect(journal).toMatchObject({ merge: true, beforeRevision: 0, afterRevision: 901 })
    expect(journal.resources[0]).toMatchObject({ beforeHash: null, backupPath: null })
    if (rollback) await fs.unlink(journal.resources[0]!.stagedPath)
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({
      outcome: rollback ? 'before' : 'after', revision: rollback ? 0 : 901,
    })
    if (rollback) await expect(fs.stat(fixture.lock)).rejects.toMatchObject({ code: 'ENOENT' })
    else expect(parseGroupLock(await fs.readFile(fixture.lock, 'utf8'), fixture.lock)).toEqual(fixture.merged)
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ recovered: false })
  })

  it('restores exact original bytes when forward recovery is unavailable and recovery restarts', async () => {
    const fixture = await mergeFixture({ noncanonical: true })
    await interrupt(fixture.plan, 'prepared')
    const journal = await readJournal(fixture.lock)
    await fs.unlink(journal.resources[0]!.stagedPath)
    const sentinel = new Error('interrupt recovery')
    await expect(recoverPendingTransaction({ ...fixture.request, barrier: point => {
      if (point === 'before-cleanup') throw sentinel
    } })).rejects.toBe(sentinel)
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'before', revision: 4 })
    expect(await fs.readFile(fixture.lock, 'utf8')).toBe(fixture.originalBytes)
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ recovered: false })
  })

  it('retains unknown user bytes and evidence on both recovery attempts', async () => {
    const fixture = await mergeFixture()
    await interrupt(fixture.plan, 'after-replace', 1)
    await fs.writeFile(fixture.lock, 'user edit')
    const evidence = await captureEvidence(fixture.lock)
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(recoverPendingTransaction(fixture.request)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
      expect(await captureEvidence(fixture.lock)).toEqual(evidence)
    }
  })

  it.each(['source', 'destination'] as const)('compares original %s bytes before publishing a merge', async kind => {
    const fixture = await mergeFixture()
    const source = path.join(root, 'incoming.lock.json')
    await fs.writeFile(source, serializeGroupLock(fixture.merged))
    const sourceSnapshot = await snapshot(source)
    const changedFile = kind === 'source' ? source : fixture.lock
    await expect(commitGroupTransaction({ ...fixture.plan, sources: [sourceSnapshot], barrier: async point => {
      if (point === 'staged') await fs.writeFile(changedFile, 'external edit')
    } })).rejects.toMatchObject({ code: kind === 'source' ? 'SOURCE_CHANGED' : 'LOCK_CHANGED' })
    expect(await fs.readFile(changedFile, 'utf8')).toBe('external edit')
    await expectNoJournal(fixture.lock)
  })

  it.each(['source', 'destination'] as const)('preserves published evidence after original %s bytes change', async kind => {
    const fixture = await mergeFixture()
    const source = path.join(root, 'incoming.lock.json')
    await fs.writeFile(source, serializeGroupLock(fixture.merged))
    const changedFile = kind === 'source' ? source : fixture.lock
    await expect(commitGroupTransaction({ ...fixture.plan, sources: [await snapshot(source)], barrier: async point => {
      if (point === 'before-replace') await fs.writeFile(changedFile, 'external edit')
    } })).rejects.toMatchObject({ code: kind === 'source' ? 'SOURCE_CHANGED' : 'LOCK_CHANGED' })
    expect(await fs.readFile(changedFile, 'utf8')).toBe('external edit')
    expect(await readJournal(fixture.lock)).toMatchObject({ state: 'committing', merge: true })
    if (kind === 'destination') {
      const evidence = await captureEvidence(fixture.lock)
      await expect(recoverPendingTransaction(fixture.request)).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT' })
      expect(await captureEvidence(fixture.lock)).toEqual(evidence)
    }
  })

  it('reports a durable receipt before committed cleanup fails', async () => {
    const fixture = await mergeFixture()
    const receipts: unknown[] = []
    const sentinel = new Error('cleanup failure')
    await expect(commitGroupTransaction({ ...fixture.plan, onCommitted: result => { receipts.push(result) }, barrier: point => {
      if (point === 'committed') throw sentinel
    } })).rejects.toBe(sentinel)
    expect(receipts).toEqual([{ changed: true, revision: 901, journalPath: transactionJournalPath(fixture.lock) }])
    expect(await readJournal(fixture.lock)).toMatchObject({ state: 'committed', merge: true })
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'after', revision: 901 })
  })

  it('does not report a durable receipt at the final lock barrier', async () => {
    const fixture = await mergeFixture()
    const receipt = vi.fn()
    await interrupt({ ...fixture.plan, onCommitted: receipt }, 'after-replace', 1)
    expect(receipt).not.toHaveBeenCalled()
    expect(await recoverPendingTransaction(fixture.request)).toMatchObject({ outcome: 'after', revision: 901 })
  })

  it('rejects non-advancing and unsafe revisions before journal or payload writes', async () => {
    const fixture = await mergeFixture()
    for (const revision of [4, 0, Number.MAX_SAFE_INTEGER + 1]) {
      const commit = commitGroupTransaction({ ...fixture.plan, project: { ...fixture.plan.project!, mergeLock: {
        ...fixture.merged, revision,
      } } })
      if (Number.isSafeInteger(revision)) {
        await expect(commit).rejects.toMatchObject({ code: 'TRANSACTION_INVALID', file: fixture.lock,
          message: expect.stringContaining('Merged revision must advance') })
      } else {
        await expect(commit).rejects.toMatchObject({ issues: expect.arrayContaining([expect.objectContaining({ path: ['revision'] })]) })
      }
      expect(await fs.readFile(fixture.lock, 'utf8')).toBe(fixture.originalBytes)
      expect(await fs.readdir(root)).toEqual(['lexaflow.lock.json'])
    }
  })

  it('rejects unsupported before locks without permitting a mixed reset', async () => {
    const fixture = await mergeFixture()
    await fs.writeFile(fixture.lock, '{"version":7}')
    const project = { ...fixture.plan.project!, snapshot: await snapshot(fixture.lock), expectedRevision: null }
    await expect(commitGroupTransaction({ ...fixture.plan, project })).rejects.toMatchObject({ code: 'LOCK_UNSUPPORTED_VERSION' })
    await expect(commitGroupTransaction({ ...fixture.plan, project: { ...project, resetLock: true } })).rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
    expect(await fs.readFile(fixture.lock, 'utf8')).toBe('{"version":7}')
  })

  it('rejects locale/output/patch writes under the whole-lock plan', async () => {
    const fixture = await mergeFixture()
    const output = path.join(root, 'fr.json')
    const outputPlan = { kind: 'authoring' as const, snapshot: { file: output, hash: null }, bytes: '{}' }
    for (const plan of [
      { ...fixture.plan, locale: 'fr' },
      { ...fixture.plan, outputs: [outputPlan] },
      { ...fixture.plan, project: { ...fixture.plan.project!, patches: [] } },
    ]) await expect(commitGroupTransaction(plan)).rejects.toMatchObject({ code: 'TRANSACTION_INVALID', file: fixture.lock,
      message: expect.stringContaining('Whole-lock merges require a state-only project transaction') })
    expect(await fs.readdir(root)).toEqual(['lexaflow.lock.json'])
  })

  it('strictly isolates merge journal revision jumps from ordinary/reset/import transitions', async () => {
    const fixture = await mergeFixture()
    await interrupt(fixture.plan, 'prepared')
    const journal = await readJournal(fixture.lock)
    const { merge: _, ...ordinary } = journal
    for (const invalid of [
      ordinary, { ...journal, merge: false }, { ...journal, beforeRevision: null },
      { ...journal, afterRevision: 4 }, { ...journal, lockRebuild: true },
      { ...journal, locale: 'fr' }, { ...journal, projectLockPath: null },
      { ...journal, resources: [...journal.resources, { ...journal.resources[0], path: path.join(root, 'fr.json') }] },
      { ...journal, resources: [{ ...journal.resources[0], beforeHash: null, backupPath: null }] },
    ]) expect(TransactionJournalSchema.safeParse(invalid).success).toBe(false)
  })

  it('rejects a recorded after revision that does not match the merged payload', async () => {
    const fixture = await mergeFixture()
    await interrupt(fixture.plan, 'prepared')
    const journal = await readJournal(fixture.lock)
    await fs.writeFile(transactionJournalPath(fixture.lock), JSON.stringify({ ...journal, afterRevision: 902 }))
    const evidence = await captureEvidence(fixture.lock)
    const stage = journal.resources.at(-1)!.stagedPath
    await expect(recoverPendingTransaction(fixture.request)).rejects.toMatchObject({
      code: 'RECOVERY_CONFLICT', paths: [stage], message: `RECOVERY_CONFLICT ${stage}: Lock revision does not match the journal`,
    })
    expect(await captureEvidence(fixture.lock)).toEqual(evidence)
  })
})
