import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildDefaultConfig } from '../../src/config/defaults.js'
import { buildRuntimeGroups } from '../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../src/core/source-catalog.js'
import { emitGroupedDocument, type RuntimeValue } from '../../src/emitters/grouped.js'
import { withWriteResources, writeResourceGuardPath, type WriteLease } from '../../src/lock/coordinator.js'
import { emptyGroupLock, parseGroupLock, serializeGroupLock, withGroupTarget } from '../../src/lock/v8-codec.js'
import { commitGroupTransaction, renderRuntimeOutput, transactionJournalPath, TransactionJournalSchema, type TransactionPrune, type RuntimeTransactionOutput } from '../../src/lock/transaction.js'
import type { TargetState } from '../../src/lock/v8-schema.js'
import { createGroupId } from '../../src/utils/identity.js'

let root: string
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
type Plan = Parameters<typeof commitGroupTransaction>[0]
type Barrier = NonNullable<Plan['barrier']>

beforeEach(async () => { root = await fs.mkdtemp(path.join(process.cwd(), '.group-transaction-')) })
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(root, { recursive: true, force: true })
})

async function snapshot(file: string) {
  try { return { file, hash: hash(await fs.readFile(file)) } }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { file, hash: null }
    throw error
  }
}

async function fixture(input: unknown = { greeting: 'Hallo' }) {
  const source = path.join(root, 'de.json')
  const lock = path.join(root, 'lexaflow.lock.json')
  await fs.writeFile(source, JSON.stringify(input))
  const catalog = buildSourceCatalog(input, { file: source, namespace: '' })
  const options = { ...buildDefaultConfig(), sourceLocale: 'de', targetLocales: ['en'], outputDir: root }
  const groups = buildRuntimeGroups(catalog.entries, new Map([[source, catalog.tree]]), options)
  const first = groups[0]
  if (!first) throw new Error('Missing test group')
  const output = first.outputPath
  const plan: Plan = {
    locale: 'en', sources: [await snapshot(source)],
    outputs: [{ kind: 'runtime', snapshot: await snapshot(output), groups, values: new Map(groups.map(group => [group.id, 'Hello'])) }],
    project: { snapshot: await snapshot(lock), expectedRevision: 0 },
  }
  return { source, output, lock, groups, plan }
}

async function standalone(before?: string, after = '{"greeting":"Hallo"}\n') {
  const file = path.join(root, 'authoring.json')
  if (before !== undefined) await fs.writeFile(file, before)
  const plan: Plan = {
    locale: null, sources: [], project: null,
    outputs: [{ kind: 'authoring', snapshot: await snapshot(file), bytes: after }],
  }
  return { file, plan }
}

async function readJournal(anchor: string) {
  return TransactionJournalSchema.parse(JSON.parse(await fs.readFile(transactionJournalPath(anchor), 'utf8')))
}

describe('recoverable grouped transactions', () => {
  it('publishes outputs before the final revision, persists progress, and cleans unique adjacent files', async () => {
    const { output, lock, plan } = await fixture()
    const events: string[] = []
    const barrier: Barrier = async (point, journal) => {
      events.push(point)
      for (const resource of journal.resources) {
        expect(path.dirname(resource.stagedPath)).toBe(path.dirname(resource.path))
        expect(resource.stagedPath).toContain(journal.id)
        if (resource.backupPath !== null) {
          expect(path.dirname(resource.backupPath)).toBe(path.dirname(resource.path))
          expect(resource.backupPath).toContain(journal.id)
        }
      }
      if (point === 'prepared') {
        expect((await readJournal(lock)).state).toBe('prepared')
        await expect(fs.readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
        for (const resource of journal.resources) expect(hash(await fs.readFile(resource.stagedPath))).toBe(resource.afterHash)
      }
      if (point === 'after-replace' && journal.resources.some(resource => resource.path === output && resource.replaced)
        && !journal.resources.some(resource => resource.path === lock && resource.replaced)) {
        expect(await fs.readFile(output, 'utf8')).toContain('Hello')
        await expect(fs.readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      if (point === 'committed') {
        expect((await readJournal(lock)).state).toBe('committed')
        expect(parseGroupLock(await fs.readFile(lock, 'utf8'), lock).revision).toBe(1)
      }
    }
    expect(await commitGroupTransaction({ ...plan, barrier })).toMatchObject({ changed: true, revision: 1 })
    expect(events.indexOf('prepared')).toBeLessThan(events.indexOf('before-replace'))
    expect(events.at(-1)).toBe('committed')
    await expect(fs.readFile(transactionJournalPath(lock))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await fs.readdir(root)).filter(name => name.includes('.stage') || name.includes('.backup'))).toEqual([])
  })

  it('replaces whole selected target state while preserving the other locale', async () => {
    const { lock, groups, plan } = await fixture()
    const group = groups[0]
    if (!group) throw new Error('Missing group')
    const target: TargetState = { valueHash: hash('Hello'), inputHash: hash('source'), origin: 'machine' }
    const other: TargetState = { valueHash: hash('Bonjour'), inputHash: hash('older'), origin: 'human' }
    let existing = withGroupTarget(emptyGroupLock(), group.id, 'fr', other)
    existing = withGroupTarget(existing, group.id, 'en', { ...target, count: true, reviewed: { valueHash: target.valueHash, policyHash: hash('policy'), checks: [] } })
    await fs.writeFile(lock, serializeGroupLock(existing))
    await commitGroupTransaction({ ...plan, project: { snapshot: await snapshot(lock), expectedRevision: 0, patches: [{ id: group.id, target }] } })
    const committed = parseGroupLock(await fs.readFile(lock, 'utf8'), lock)
    expect(committed.groups[group.id]?.targets).toEqual({ en: target, fr: other })
    expect(committed.revision).toBe(1)
  })

  it('writes the same lock bytes as applying each patch on its own', async () => {
    const { lock, plan } = await fixture()
    const [kept, replaced, pruned, added] = ['kept', 'replaced', 'pruned', 'added'].map(key => createGroupId('demo', ['section', key]))
    if (!kept || !replaced || !pruned || !added) throw new Error('Missing group IDs')
    const state = (value: string): TargetState => ({ valueHash: hash(value), inputHash: hash(`input ${value}`), origin: 'machine' })
    let existing = withGroupTarget({ ...emptyGroupLock(), revision: 5 }, kept, 'fr', state('kept fr'))
    existing = withGroupTarget(existing, kept, 'en', state('kept en'))
    existing = withGroupTarget(existing, replaced, 'en', state('old'))
    existing = withGroupTarget(existing, pruned, 'en', state('pruned'))
    await fs.writeFile(lock, serializeGroupLock(existing))
    const patches = [
      { id: replaced, target: { ...state('new'), origin: 'human' as const, count: true as const } },
      { id: pruned },
      { id: added, target: state('added') },
      { id: kept },
    ]
    const expected = patches.reduce((current, patch) => withGroupTarget(current, patch.id, 'en', patch.target), existing)
    expect(await commitGroupTransaction({ ...plan, outputs: [], project: { snapshot: await snapshot(lock), expectedRevision: 5, patches } }))
      .toMatchObject({ changed: true, revision: 6 })
    expect(await fs.readFile(lock, 'utf8')).toBe(serializeGroupLock({ ...expected, revision: 6 }))
    expect(Object.keys(parseGroupLock(await fs.readFile(lock, 'utf8'), lock).groups).sort()).toEqual([added, kept, replaced].sort())
  })

  it('rejects duplicate patch IDs and patches without a locale', async () => {
    const { lock, plan, groups } = await fixture()
    const id = groups[0]!.id
    const target: TargetState = { valueHash: hash('a'), inputHash: hash('b'), origin: 'machine' }
    const project = { snapshot: await snapshot(lock), expectedRevision: 0 }
    await expect(commitGroupTransaction({ ...plan, project: { ...project, patches: [{ id, target }, { id }] } }))
      .rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
    await expect(commitGroupTransaction({ ...plan, locale: null, outputs: [], project: { ...project, patches: [{ id, target }] } }))
      .rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
    await expect(fs.readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('preserves exact output and lock bytes and revision on a true no-op', async () => {
    const { output, lock, groups, plan } = await fixture()
    const outputBytes = emitGroupedDocument(groups, new Map(groups.map(group => [group.id, 'Hello'])))
    const lockBytes = JSON.stringify({ version: 8, revision: 7, groups: {} })
    await fs.writeFile(output, outputBytes)
    await fs.writeFile(lock, lockBytes)
    const result = await commitGroupTransaction({ ...plan, outputs: [{ ...plan.outputs[0]!, snapshot: await snapshot(output) }], project: { snapshot: await snapshot(lock), expectedRevision: 7 } })
    expect(result).toMatchObject({ changed: false, revision: 7 })
    expect(await fs.readFile(output, 'utf8')).toBe(outputBytes)
    expect(await fs.readFile(lock, 'utf8')).toBe(lockBytes)
    await expect(fs.readFile(transactionJournalPath(lock))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([false, true])('preserves compact unsorted runtime bytes for semantic no-op with selected values=%s', async (selected) => {
    const { plan, lock, output, groups } = await fixture({ greeting: 'Hallo', zebra: 'Zebra' })
    const originalBytes = '{"zebra":"Existing","greeting":"Hello"}'
    await fs.writeFile(output, originalBytes)
    const lockBytes = JSON.stringify({ version: 8, revision: 9, groups: {} })
    await fs.writeFile(lock, lockBytes)
    const greeting = groups.find(group => group.runtimeKey[0] === 'greeting')
    if (!greeting) throw new Error('Missing greeting group')
    expect(await commitGroupTransaction({ ...plan, outputs: [{ kind: 'runtime', snapshot: await snapshot(output), groups,
      values: new Map(selected ? [[greeting.id, 'Hello']] : []) }], project: { snapshot: await snapshot(lock), expectedRevision: 9 },
    })).toMatchObject({ changed: false, revision: 9 })
    expect(await fs.readFile(output, 'utf8')).toBe(originalBytes)
    expect(await fs.readFile(lock, 'utf8')).toBe(lockBytes)
    await expect(fs.readFile(transactionJournalPath(lock))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('preserves original bytes for missing-property and same-length array-tail no-op pruning', async () => {
    const { plan, lock, output, groups } = await fixture({ list: ['Erstes', 'Zweites'], greeting: 'Hallo' })
    const originalBytes = '{"list":["First","Second"],"greeting":"Hello"}\n'
    await fs.writeFile(output, originalBytes)
    const lockBytes = JSON.stringify({ version: 8, revision: 4, groups: {} })
    await fs.writeFile(lock, lockBytes)
    expect(await commitGroupTransaction({ ...plan, outputs: [{ kind: 'runtime', snapshot: await snapshot(output), groups,
      values: new Map(), prunes: [{ kind: 'property', path: ['absent'] }, { kind: 'array-tail', path: ['list'], length: 2 }] }],
      project: { snapshot: await snapshot(lock), expectedRevision: 4 },
    })).toMatchObject({ changed: false, revision: 4 })
    expect(await fs.readFile(output, 'utf8')).toBe(originalBytes)
    expect(await fs.readFile(lock, 'utf8')).toBe(lockBytes)
    await expect(fs.readFile(transactionJournalPath(lock))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('commits a changed output beside an unchanged output with no journal entry', async () => {
    const { plan, output, lock } = await fixture()
    const unchanged = path.join(root, 'fr.json')
    await fs.writeFile(unchanged, 'original')
    const selected = { kind: 'authoring', snapshot: await snapshot(unchanged), bytes: 'original' } as const
    const prepared: string[] = []
    expect(await commitGroupTransaction({ ...plan, outputs: [...plan.outputs, selected], barrier: (point, journal) => {
      if (point === 'prepared') prepared.push(...journal.resources.map(resource => resource.path))
    } })).toMatchObject({ changed: true, revision: 1 })
    expect(prepared).toEqual([output, lock])
    expect(await fs.readFile(unchanged, 'utf8')).toBe('original')
  })

  it('writes a real runtime value change and advances revision despite noncanonical original formatting', async () => {
    const { plan, lock, output } = await fixture()
    await fs.writeFile(output, '{"greeting":"Old"}')
    await fs.writeFile(lock, JSON.stringify({ version: 8, revision: 3, groups: {} }))
    expect(await commitGroupTransaction({ ...plan, outputs: [{ ...plan.outputs[0]!, snapshot: await snapshot(output) }],
      project: { snapshot: await snapshot(lock), expectedRevision: 3 },
    })).toMatchObject({ changed: true, revision: 4 })
    expect(JSON.parse(await fs.readFile(output, 'utf8'))).toEqual({ greeting: 'Hello' })
    expect(parseGroupLock(await fs.readFile(lock, 'utf8'), lock).revision).toBe(4)
  })

  it('preserves noncanonical lock bytes for a semantically unchanged target patch', async () => {
    const { plan, lock, groups } = await fixture()
    const group = groups[0]
    if (!group) throw new Error('Missing group')
    const target: TargetState = { origin: 'human', inputHash: hash('original input'), valueHash: hash('original value') }
    const existing = withGroupTarget({ ...emptyGroupLock(), revision: 12 }, group.id, 'en', target)
    const originalBytes = `  ${JSON.stringify(existing)}  \n`
    await fs.writeFile(lock, originalBytes)
    expect(await commitGroupTransaction({ ...plan, outputs: [], project: {
      snapshot: await snapshot(lock), expectedRevision: 12,
      patches: [{ id: group.id, target: { valueHash: target.valueHash, inputHash: target.inputHash, origin: 'human' } }],
    } })).toMatchObject({ changed: false, revision: 12 })
    expect(await fs.readFile(lock, 'utf8')).toBe(originalBytes)
    await expect(fs.readFile(transactionJournalPath(lock))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps an absent project lock absent when no output or state changes', async () => {
    const { plan, lock } = await fixture()
    expect(await commitGroupTransaction({ ...plan, outputs: [] })).toMatchObject({ changed: false, revision: 0 })
    await expect(fs.readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(transactionJournalPath(lock))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await fs.readdir(root)).toEqual(['de.json'])
  })

  it('advances project revision for source-only artifacts with no state patch', async () => {
    const { plan, lock } = await fixture()
    await commitGroupTransaction({ ...plan, locale: null })
    expect(parseGroupLock(await fs.readFile(lock, 'utf8'), lock)).toEqual({ version: 8, revision: 1, groups: {} })
  })

  it.each(['source', 'output', 'lock'] as const)('refuses original-plan %s drift and preserves external bytes', async (which) => {
    const f = await fixture()
    const external = which === 'lock' ? JSON.stringify({ version: 8, revision: 0, groups: {} }) : '{"external":"edit"}'
    await fs.writeFile(f[which], external)
    await expect(commitGroupTransaction(f.plan)).rejects.toMatchObject({ code: which === 'source' ? 'SOURCE_CHANGED' : which === 'output' ? 'OUTPUT_CHANGED' : 'LOCK_CHANGED' })
    expect(await fs.readFile(f[which], 'utf8')).toBe(external)
    await expect(fs.readFile(transactionJournalPath(f.lock))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects lock edits even when the parsed revision remains unchanged', async () => {
    const { plan, lock } = await fixture()
    await fs.writeFile(lock, serializeGroupLock(emptyGroupLock()))
    const captured = await snapshot(lock)
    await fs.writeFile(lock, JSON.stringify(emptyGroupLock()))
    await expect(commitGroupTransaction({ ...plan, project: { snapshot: captured, expectedRevision: 0 } })).rejects.toMatchObject({ code: 'LOCK_CHANGED' })
    expect(await fs.readFile(lock, 'utf8')).toBe(JSON.stringify(emptyGroupLock()))
  })

  it.each(['source', 'output', 'lock'] as const)('rechecks original %s hashes after staging before any replacement', async (which) => {
    const f = await fixture()
    const external = '{"external":"Changed after staging"}'
    await expect(commitGroupTransaction({ ...f.plan, barrier: async point => {
      if (point === 'staged') await fs.writeFile(f[which], external)
    } })).rejects.toMatchObject({ code: which === 'source' ? 'SOURCE_CHANGED' : which === 'output' ? 'OUTPUT_CHANGED' : 'LOCK_CHANGED' })
    expect(await fs.readFile(f[which], 'utf8')).toBe(external)
    for (const file of [f.output, f.lock].filter(file => file !== f[which])) {
      await expect(fs.readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    await expect(fs.readFile(transactionJournalPath(f.lock))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await fs.readdir(root)).filter(name => name.includes('.stage') || name.includes('.backup'))).toEqual([])
  })

  it('rejects a held lease whose guard ownership changes after staging', async () => {
    const { plan, source, output, lock } = await fixture()
    await withWriteResources([source, output, lock], async lease => {
      const guard = writeResourceGuardPath(output)
      const ownerFile = path.join(guard, `${lease.owner.pid}-${lease.owner.token}.owner`)
      const originalOwner = await fs.readFile(ownerFile, 'utf8')
      try {
        await expect(commitGroupTransaction({ ...plan, lease, barrier: async point => {
          if (point === 'staged') await fs.writeFile(ownerFile, '{"unexpected":"owner"}')
        } })).rejects.toBeInstanceOf(Error)
        await expect(fs.readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(fs.readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
      } finally { await fs.writeFile(ownerFile, originalOwner) }
    })
  })

  it('accepts a live caller-held lease without reacquiring its guards', async () => {
    const { plan, source, output, lock } = await fixture()
    await withWriteResources([source, output, lock], async lease => {
      expect(await commitGroupTransaction({ ...plan, lease })).toMatchObject({ changed: true, revision: 1 })
    }, { timeoutMs: 100 })
  })

  it('refuses an expired lease before writing', async () => {
    const { plan, source, output, lock } = await fixture()
    let expired: WriteLease | undefined
    await withWriteResources([source, output, lock], async lease => { expired = lease })
    if (!expired) throw new Error('Missing lease')
    await expect(commitGroupTransaction({ ...plan, lease: expired })).rejects.toBeInstanceOf(Error)
    await expect(fs.readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses a lease missing a destination guard', async () => {
    const { plan, source, output } = await fixture()
    await withWriteResources([source], async lease => {
      await expect(commitGroupTransaction({ ...plan, lease })).rejects.toBeInstanceOf(Error)
      await expect(fs.readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  it('leaves all destinations untouched if staging fails', async () => {
    const { plan, output, lock } = await fixture()
    const open = fs.open.bind(fs)
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (String(args[0]).includes('.stage')) throw new Error('Injected stage failure')
      return open(...args)
    })
    await expect(commitGroupTransaction(plan)).rejects.toThrow('Injected stage failure')
    await expect(fs.readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(transactionJournalPath(lock))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('preserves a journal stage owned by another writer after an exclusive-create collision', async () => {
    const { file, plan } = await standalone('original', 'replacement')
    const journal = transactionJournalPath(file)
    const open = fs.open.bind(fs)
    let foreignStage = ''
    const fault = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const target = String(args[0])
      if (target.startsWith(journal + '.') && target.endsWith('.stage')) {
        foreignStage = target
        await fs.writeFile(target, 'foreign bytes', { flag: 'wx' })
      }
      return open(...args)
    })
    try { await expect(commitGroupTransaction(plan)).rejects.toMatchObject({ code: 'EEXIST' }) }
    finally { fault.mockRestore() }
    expect(await fs.readFile(foreignStage, 'utf8')).toBe('foreign bytes')
    expect(await fs.readFile(file, 'utf8')).toBe('original')
    expect((await fs.readdir(root)).sort()).toEqual([path.basename(file), path.basename(foreignStage)].sort())
  })

  it('preserves an existing journal when the preflight read fails', async () => {
    const { file, plan } = await standalone('original', 'replacement')
    const journal = transactionJournalPath(file)
    await fs.writeFile(journal, 'interrupted transaction')
    const read = fs.readFile.bind(fs)
    const fault = Object.assign(new Error('Journal read failed'), { code: 'EIO' })
    const monitor = vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
      if (args[0] === journal) throw fault
      return read(...args)
    })
    try { await expect(commitGroupTransaction(plan)).rejects.toBe(fault) }
    finally { monitor.mockRestore() }
    expect(await fs.readFile(file, 'utf8')).toBe('original')
    expect(await fs.readFile(journal, 'utf8')).toBe('interrupted transaction')
    await expect(commitGroupTransaction(plan)).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED', file: journal })
  })

  it('retains journal, prior bytes and stages after replacement interruption', async () => {
    const { plan, output, lock } = await fixture()
    const before = '{"greeting":"Old"}\n'
    await fs.writeFile(output, before)
    await expect(commitGroupTransaction({ ...plan, outputs: [{ ...plan.outputs[0]!, snapshot: await snapshot(output) }], barrier: (point) => {
      if (point === 'after-replace') throw new Error('Process interruption')
    } })).rejects.toThrow('Process interruption')
    const journal = await readJournal(lock)
    const resource = journal.resources.find(item => item.path === output)
    expect(resource?.replaced).toBe(true)
    if (!resource?.backupPath) throw new Error('Missing original backup')
    expect(await fs.readFile(resource.backupPath, 'utf8')).toBe(before)
    expect(await fs.readFile(output, 'utf8')).toContain('Hello')
    expect(journal.state).not.toBe('committed')
    await expect(commitGroupTransaction({ ...plan, outputs: [{ ...plan.outputs[0]!, snapshot: await snapshot(output) }] })).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
  })

  it('withholds incomplete new array containers and permits a separate sibling transaction', async () => {
    const { plan, groups, output, lock } = await fixture({ list: ['Erstes', 'Zweites'], sibling: 'Hallo' })
    const arrayGroups = groups.filter(group => group.runtimeKey[0] === 'list')
    const first = arrayGroups[0]
    const sibling = groups.find(group => group.runtimeKey[0] === 'sibling')
    if (!first || !sibling) throw new Error('Missing array fixture groups')
    await expect(commitGroupTransaction({ ...plan, outputs: [{ kind: 'runtime', snapshot: await snapshot(output), groups, values: new Map([[first.id, 'First']]) }] })).rejects.toBeInstanceOf(Error)
    await expect(fs.readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
    await commitGroupTransaction({ ...plan, outputs: [{ kind: 'runtime', snapshot: await snapshot(output), groups, values: new Map([[sibling.id, 'Hello']]) }] })
    expect(JSON.parse(await fs.readFile(output, 'utf8'))).toEqual({ sibling: 'Hello' })
  })

  it('commits all array indices together without holes or null fallbacks', async () => {
    const { plan, output } = await fixture({ list: ['Erstes', 'Zweites'] })
    await commitGroupTransaction(plan)
    expect(JSON.parse(await fs.readFile(output, 'utf8'))).toEqual({ list: ['Hello', 'Hello'] })
  })

  it('withholds partial array extension and preserves original indices before a complete append', async () => {
    const { plan, groups, output, lock } = await fixture({ list: ['Erstes', 'Zweites', 'Drittes'] })
    const before = '{"list":["Existing"]}\n'
    await fs.writeFile(output, before)
    const second = groups.find(group => group.runtimeKey[1] === 1)
    const third = groups.find(group => group.runtimeKey[1] === 2)
    if (!second || !third) throw new Error('Missing extension groups')
    const captured = await snapshot(output)
    await expect(commitGroupTransaction({ ...plan, outputs: [{ kind: 'runtime', snapshot: captured, groups, values: new Map([[second.id, 'Second']]) }] })).rejects.toBeInstanceOf(Error)
    expect(await fs.readFile(output, 'utf8')).toBe(before)
    await expect(fs.readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
    await commitGroupTransaction({ ...plan, outputs: [{ kind: 'runtime', snapshot: captured, groups, values: new Map([[second.id, 'Second'], [third.id, 'Third']]) }] })
    expect(JSON.parse(await fs.readFile(output, 'utf8'))).toEqual({ list: ['Existing', 'Second', 'Third'] })
  })

  it('creates a missing locale output even when pruning an absent orphan key', async () => {
    const { plan, output } = await fixture()
    const target = plan.outputs[0]
    if (target?.kind !== 'runtime') throw new Error('Missing runtime output')
    expect(await commitGroupTransaction({ ...plan, outputs: [{ ...target, prunes: [{ kind: 'property', path: ['obsolete'] }] }] }))
      .toMatchObject({ changed: true, revision: 1 })
    expect(JSON.parse(await fs.readFile(output, 'utf8'))).toEqual({ greeting: 'Hello' })
  })

  it('prunes a whole orphan property while preserving unrelated values', async () => {
    const { plan, output, groups } = await fixture()
    await fs.writeFile(output, '{"orphan":{"list":["Old","Older"]},"greeting":"Existing","custom":{"keep":true}}')
    await commitGroupTransaction({ ...plan, outputs: [{ kind: 'runtime', snapshot: await snapshot(output), groups,
      values: new Map(), prunes: [{ kind: 'property', path: ['orphan'] }] }] })
    expect(JSON.parse(await fs.readFile(output, 'utf8'))).toEqual({ greeting: 'Existing', custom: { keep: true } })
  })

  it('prunes only a complete contiguous array tail without shifting retained indices', async () => {
    const { plan, output, groups } = await fixture({ list: ['Erstes', 'Zweites', 'Drittes'], sibling: 'Hallo' })
    await fs.writeFile(output, '{"list":["Keep","Remove","Also remove"],"sibling":"Existing"}')
    await commitGroupTransaction({ ...plan, outputs: [{ kind: 'runtime', snapshot: await snapshot(output), groups,
      values: new Map(), prunes: [{ kind: 'array-tail', path: ['list'], length: 1 }] }] })
    expect(JSON.parse(await fs.readFile(output, 'utf8'))).toEqual({ list: ['Keep'], sibling: 'Existing' })
  })

  it('refuses pruning a middle array index before touching the destination', async () => {
    const { plan, output, lock, groups } = await fixture({ list: ['Erstes', 'Zweites', 'Drittes'] })
    const before = '{"list":["First","Second","Third"]}'
    await fs.writeFile(output, before)
    await expect(commitGroupTransaction({ ...plan, outputs: [{ kind: 'runtime', snapshot: await snapshot(output), groups,
      values: new Map(), prunes: [{ kind: 'property', path: ['list', 1] }] }] })).rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
    expect(await fs.readFile(output, 'utf8')).toBe(before)
    await expect(fs.readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses a tail prune overlapping a selected translated group', async () => {
    const { plan, output, groups } = await fixture({ list: ['Erstes', 'Zweites', 'Drittes'] })
    const before = '{"list":["First","Second","Third"]}'
    await fs.writeFile(output, before)
    const last = groups.find(group => group.runtimeKey[1] === 2)
    if (!last) throw new Error('Missing last array group')
    await expect(commitGroupTransaction({ ...plan, outputs: [{ kind: 'runtime', snapshot: await snapshot(output), groups,
      values: new Map([[last.id, 'New third']]), prunes: [{ kind: 'array-tail', path: ['list'], length: 1 }] }] })).rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
    expect(await fs.readFile(output, 'utf8')).toBe(before)
  })

  it('rejects a destination colliding with the project journal before mutation', async () => {
    const { plan, lock } = await fixture()
    const journal = transactionJournalPath(lock)
    await expect(commitGroupTransaction({ ...plan, outputs: [{ kind: 'authoring', snapshot: await snapshot(journal), bytes: '{"greeting":"Hallo"}' }] })).rejects.toMatchObject({ code: 'TRANSACTION_INVALID' })
    await expect(fs.readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await fs.readdir(root)).toEqual(['de.json'])
  })

  it('creates standalone authoring output with null project fields and no config or lock', async () => {
    const { file, plan } = await standalone()
    await commitGroupTransaction({ ...plan, barrier: async (point, journal) => {
      if (point !== 'prepared') return
      expect(journal.projectLockPath).toBeNull()
      expect(journal.beforeRevision).toBeNull()
      expect(journal.afterRevision).toBeNull()
      expect((await readJournal(file)).resources).toHaveLength(1)
    } })
    expect(await fs.readFile(file, 'utf8')).toBe('{"greeting":"Hallo"}\n')
    expect(await fs.readdir(root)).toEqual(['authoring.json'])
  })

  it('preserves standalone exact bytes on no-op and creates no journal', async () => {
    const bytes = '{ "greeting" : "Hallo" }\n'
    const { file, plan } = await standalone(bytes, bytes)
    expect(await commitGroupTransaction(plan)).toMatchObject({ changed: false, revision: null })
    expect(await fs.readFile(file, 'utf8')).toBe(bytes)
    expect(await fs.readdir(root)).toEqual(['authoring.json'])
  })

  it('refuses destination edits made after standalone import planning', async () => {
    const { file, plan } = await standalone('{"greeting":"Alt"}')
    await fs.writeFile(file, '{"greeting":"External"}')
    await expect(commitGroupTransaction(plan)).rejects.toMatchObject({ code: 'OUTPUT_CHANGED' })
    expect(await fs.readFile(file, 'utf8')).toBe('{"greeting":"External"}')
    expect(await fs.readdir(root)).toEqual(['authoring.json'])
  })
})

describe('group transaction runtime', () => {
  it('commits 6 locales over 5,000 groups', async () => {
    const lock = path.join(root, 'lexaflow.lock.json')
    const ids = Array.from({ length: 5_000 }, (_, index) => createGroupId('demo', [`section${index % 50}`, `item${index}`]))
    const locales = ['fr', 'it', 'es', 'nl', 'sv', 'da']
    const elapsed: number[] = []
    for (const [index, locale] of locales.entries()) {
      const patches = ids.map(id => ({ id, target: { valueHash: hash(`${locale} ${id}`), inputHash: hash(id), origin: 'baseline' as const } }))
      const start = performance.now()
      await commitGroupTransaction({ locale, sources: [], outputs: [], project: { snapshot: await snapshot(lock), expectedRevision: index, patches } })
      elapsed.push(performance.now() - start)
    }
    const committed = parseGroupLock(await fs.readFile(lock, 'utf8'), lock)
    expect(committed.revision).toBe(6)
    expect(Object.keys(committed.groups)).toHaveLength(5_000)
    expect(Object.keys(committed.groups[ids[0]!]!.targets)).toHaveLength(6)
    const total = elapsed.reduce((sum, value) => sum + value, 0)
    expect(total).toBeLessThan(20_000)
    console.info(`group transaction: 6 locales over 5,000 groups in ${Math.round(total)} ms (${elapsed.map(Math.round).join(', ')})`)
  }, 60_000)
})

describe('transaction preflight', () => {
  it('requires one authoring output for a standalone transaction', async () => {
    const { plan, file } = await standalone()
    const output = { kind: 'authoring', snapshot: await snapshot(file), bytes: 'updated' } as const
    for (const invalid of [
      { ...plan, locale: 'de' }, { ...plan, outputs: [] }, { ...plan, outputs: [output, output] },
      { ...plan, outputs: [{ kind: 'runtime', snapshot: output.snapshot, groups: [], values: new Map<string, string>() } as const] },
    ]) {
      await expect(commitGroupTransaction(invalid)).rejects.toMatchObject({
        code: 'TRANSACTION_INVALID', file: '', message: 'TRANSACTION_INVALID : Standalone import requires exactly one authoring destination',
      })
    }
    expect(await fs.readdir(root)).toEqual([])
  })

  it('rejects runtime groups belonging to another file or locale before writing', async () => {
    const { plan, groups, output, lock } = await fixture({ greeting: 'Hallo', farewell: 'Tschüss' })
    const [valid, group] = groups
    if (!valid || !group) throw new Error('Missing runtime groups')
    for (const wrong of [{ ...group, outputPath: lock }, { ...group, locale: 'fr' }]) {
      await expect(commitGroupTransaction({ ...plan, outputs: [{ kind: 'runtime', snapshot: await snapshot(output),
        groups: [valid, wrong], values: new Map([[group.id, 'Updated']]) }] })).rejects.toMatchObject({
        file: output, code: 'TRANSACTION_INVALID', message: `TRANSACTION_INVALID ${output}: Runtime groups must match the output and selected locale`,
      })
    }
    expect(await fs.readdir(root)).toEqual(['de.json'])
  })

  it('requires distinct destinations and reserves the journal against source inputs', async () => {
    const { plan, output, lock } = await fixture()
    const journal = transactionJournalPath(lock)
    await expect(commitGroupTransaction({ ...plan, outputs: [...plan.outputs, ...plan.outputs] })).rejects.toMatchObject({
      code: 'TRANSACTION_INVALID', file: '', message: 'TRANSACTION_INVALID : Output and project lock resources must be distinct',
    })
    await expect(commitGroupTransaction({ ...plan, sources: [await snapshot(journal)] })).rejects.toMatchObject({
      code: 'TRANSACTION_INVALID', file: journal, message: `TRANSACTION_INVALID ${journal}: Transaction journal cannot overlap an input or destination`,
    })
    await expect(fs.readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reserves provider receipt paths for both direct and nested writes', async () => {
    const receipt = path.join(root, 'messages.lexaflow-provider-pending')
    for (const file of [receipt, path.join(receipt, 'nested.json')]) {
      await expect(commitGroupTransaction({ locale: null, sources: [], project: null,
        outputs: [{ kind: 'authoring', snapshot: await snapshot(file), bytes: '{}' }],
      })).rejects.toMatchObject({
        code: 'TRANSACTION_INVALID', file,
        message: `TRANSACTION_INVALID ${file}: Data and lock destinations cannot use reserved transaction artifact paths`,
      })
    }
    expect(await fs.readdir(root)).toEqual([])
  })

  it('copies binary authoring data and preserves its exact bytes', async () => {
    const { plan, file } = await standalone()
    const bytes = Uint8Array.from([0, 0x7f, 0xff])
    await commitGroupTransaction({ ...plan, outputs: [{ kind: 'authoring', snapshot: await snapshot(file), bytes }] })
    expect(await fs.readFile(file)).toEqual(Buffer.from(bytes))
    expect((await commitGroupTransaction({ ...plan, outputs: [{ kind: 'authoring', snapshot: await snapshot(file), bytes }] })).changed).toBe(false)
  })
})


describe('runtime pruning', () => {
  it('checks each typed prune path and leaves the input document intact on failure', async () => {
    const { output, groups } = await fixture({ catalog: { title: 'Title' }, list: ['One', 'Two'] })
    const values = new Map(groups.map(group => [group.id, 'Translated']))
    const props = { kind: 'runtime', snapshot: await snapshot(output), groups, values } as const
    const conflict = 'Pruned addresses cannot also receive values'
    const array = 'Array prune requires a complete contiguous tail'
    const property = 'Property prune requires an object parent; array indices cannot be removed'
    const cases: [RuntimeValue, TransactionPrune, string][] = [
      [{ catalog: { title: 'saved' } }, { kind: 'property', path: ['catalog'] }, conflict],
      [{ catalog: { title: 'saved' } }, { kind: 'property', path: ['catalog', 'title'] }, conflict],
      [{ old: null }, { kind: 'property', path: ['old', 'child'] }, property],
      [{ old: ['text'] }, { kind: 'property', path: ['old', 0] }, property],
      [{ old: ['text'] }, { kind: 'property', path: ['old', 'child'] }, property],
      [{}, { kind: 'property', path: ['missing', 'child'] }, property],
      [{}, { kind: 'array-tail', path: ['old'], length: 0 }, array],
      [{ old: [] }, { kind: 'array-tail', path: ['old', 'child'], length: 0 }, array],
      [{ old: {} }, { kind: 'array-tail', path: ['old'], length: 0 }, array],
      [{ old: ['x'] }, { kind: 'array-tail', path: ['old'], length: 2 }, array],
      [{ list: ['one', 'two'] }, { kind: 'array-tail', path: ['list'], length: 1 }, conflict],
    ]
    for (const [document, prune, reason] of cases) {
      const saved = structuredClone(document)
      expect(() => renderRuntimeOutput(document, { ...props, prunes: [prune] })).toThrow(`TRANSACTION_INVALID ${output}: ${reason}`)
      expect(document).toEqual(saved)
    }
  })

  it('removes empty ancestors only for incoming scalar replacements and keeps unrelated branches', async () => {
    const { output, groups } = await fixture({ tile: 'Tile' })
    const original = { tile: { summary: { title: 'Title', sub: 'Sub' } }, foo: { bar: 'old' }, stay: {} }
    const options: RuntimeTransactionOutput = { kind: 'runtime', snapshot: await snapshot(output), groups,
      values: new Map(groups.map(group => [group.id, 'New'])), prunes: [
        { kind: 'property', path: ['foo', 'bar'] }, { kind: 'property', path: ['tile', 'summary', 'title'] },
        { kind: 'property', path: ['tile', 'summary', 'sub'] },
      ] }
    expect(renderRuntimeOutput(original, options)).toEqual({ tile: 'New', foo: {}, stay: {} })
    expect(renderRuntimeOutput(original, { ...options, values: new Map() })).toEqual({ tile: { summary: {} }, foo: {}, stay: {} })
    expect(original.tile.summary).toEqual({ title: 'Title', sub: 'Sub' })
    expect(() => renderRuntimeOutput(original, { ...options, prunes: options.prunes!.slice(0, 2) })).toThrow('Replacing a container requires an explicit complete shape plan')
  })

  it('allows an overlapping ancestor prune only for an actual blocking leaf', async () => {
    const { output, groups } = await fixture({ catalog: { item: { label: 'Title' } } })
    const opts: RuntimeTransactionOutput = { kind: 'runtime', snapshot: await snapshot(output), groups,
      values: new Map(groups.map(group => [group.id, 'New'])), prunes: [{ kind: 'property', path: ['catalog', 'item'] }] }
    expect(renderRuntimeOutput({ catalog: { item: 'Old label' } }, opts)).toEqual({ catalog: { item: { label: 'New' } } })
    for (const invalid of [{ catalog: {} }, { catalog: 'Old' }]) {
      expect(() => renderRuntimeOutput(invalid, opts)).toThrow('Pruned addresses cannot also receive values')
    }
  })

  it('allows a selected group before the tail boundary and ignores unselected writes beyond it', async () => {
    const { output, groups } = await fixture({ items: ['one', 'two'] })
    const first = groups.find(group => group.runtimeKey[1] === 0)!
    const before = { items: ['old first', 'old second'] }
    const rendered = renderRuntimeOutput(before, { kind: 'runtime', snapshot: await snapshot(output), groups,
      values: new Map([[first.id, 'new first']]), prunes: [{ kind: 'array-tail', path: ['items'], length: 1 }] })
    expect(rendered).toEqual({ items: ['new first'] })
    expect(before.items).toEqual(['old first', 'old second'])
  })
})

it('keeps the destination and journal when staged bytes change before replacement', async () => {
  const { file, plan } = await standalone('original', 'replacement')
  await expect(commitGroupTransaction({ ...plan, barrier: async (point, journal) => {
    if (point === 'before-replace') await fs.writeFile(journal.resources[0]!.stagedPath, 'changed after staging')
  } })).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
  expect(await fs.readFile(file, 'utf8')).toBe('original')
  const journal = await readJournal(file)
  expect(journal.resources[0]).toMatchObject({ replaced: false, afterHash: hash('replacement') })
  expect(await fs.readFile(journal.resources[0]!.backupPath!, 'utf8')).toBe('original')
})

it('renders selected values and empty containers without mutating the input', async () => {
  const { output, groups } = await fixture({ greeting: 'Hallo' })
  const original = { greeting: 'Before', nested: { items: ['Old'] } }
  const options: RuntimeTransactionOutput = {
    kind: 'runtime', snapshot: await snapshot(output), groups, values: new Map([[groups[0]!.id, 'After']]),
    containers: [{ path: ['empty'], kind: 'array' }],
  }
  expect(renderRuntimeOutput(original, options)).toEqual({ greeting: 'After', nested: { items: ['Old'] }, empty: [] })
  expect(original).toEqual({ greeting: 'Before', nested: { items: ['Old'] } })
  expect(renderRuntimeOutput(undefined, options)).toEqual({ greeting: 'After', empty: [] })
})

it('stops a staged write when the output alias moves to another file', async () => {
  const { plan, output, lock } = await fixture()
  const alias = path.join(root, 'selected.json')
  const other = path.join(root, 'other.json')
  await fs.writeFile(output, '{}')
  await fs.writeFile(other, 'untouched')
  await fs.symlink(output, alias)
  const request = { ...plan, outputs: [{ kind: 'authoring', snapshot: await snapshot(alias), bytes: 'replacement' } as const] }
  await expect(commitGroupTransaction({ ...request, barrier: async point => {
    if (point !== 'staged') return
    await fs.unlink(alias)
    await fs.symlink(other, alias)
  } })).rejects.toMatchObject({ name: 'TransactionError', code: 'TRANSACTION_INVALID', file: '',
    message: 'TRANSACTION_INVALID : A write resource alias changed after planning' })
  expect(await fs.readFile(output, 'utf8')).toBe('{}')
  expect(await fs.readFile(alias, 'utf8')).toBe('untouched')
  await expect(fs.readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await fs.readdir(root)).toEqual(['de.json', 'en.json', 'other.json', 'selected.json'])
})

it('stops a staged write when the project lock alias moves to an identical lock', async () => {
  const { plan, output, lock } = await fixture()
  const alias = path.join(root, 'selected-lock.json')
  const other = path.join(root, 'other-lock.json')
  const original = serializeGroupLock(emptyGroupLock())
  await Promise.all([fs.writeFile(lock, original), fs.writeFile(other, original)])
  await fs.symlink(lock, alias)
  await expect(commitGroupTransaction({ ...plan, project: { snapshot: await snapshot(alias), expectedRevision: 0 },
    barrier: async point => {
      if (point !== 'staged') return
      await fs.unlink(alias)
      await fs.symlink(other, alias)
    },
  })).rejects.toMatchObject({ code: 'TRANSACTION_INVALID', message: 'TRANSACTION_INVALID : A write resource alias changed after planning' })
  await expect(fs.readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await fs.readFile(lock, 'utf8')).toBe(original)
  expect(await fs.readFile(alias, 'utf8')).toBe(original)
  expect((await fs.readdir(root)).sort()).toEqual(['de.json', 'lexaflow.lock.json', 'other-lock.json', 'selected-lock.json'])
})

it('reports the committed revision and journal before cleanup and skips no-op receipts', async () => {
  const { plan, output, lock } = await fixture()
  const onCommitted = vi.fn()
  const journalPath = transactionJournalPath(lock)
  const receipt = { changed: true, revision: 1, journalPath }
  const result = await commitGroupTransaction({ ...plan, onCommitted, barrier: async point => {
    if (point !== 'committed') return
    expect((await readJournal(lock)).state).toBe('committed')
    expect(onCommitted).toHaveBeenCalledExactlyOnceWith(receipt)
  } })
  expect(result).toEqual(receipt)
  await expect(fs.readFile(journalPath)).rejects.toMatchObject({ code: 'ENOENT' })
  const current = plan.outputs[0]
  if (!current) throw new Error('Missing fixture output')
  expect(await commitGroupTransaction({ ...plan, outputs: [{ ...current, snapshot: await snapshot(output) }],
    project: { snapshot: await snapshot(lock), expectedRevision: 1 }, onCommitted,
  })).toEqual({ changed: false, revision: 1, journalPath: null })
  expect(onCommitted).toHaveBeenCalledTimes(1)
})
