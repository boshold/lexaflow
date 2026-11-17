import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { composeGroupEngine } from '../../src/api/group-engine.js'
import { createGroupedMergeService, mergeGroupedGitArtifacts, mergeGroupedLocks } from '../../src/lock/group-merge-service.js'
import { transactionJournalPath } from '../../src/lock/transaction.js'
import { emptyGroupLock, parseGroupLock, serializeGroupLock } from '../../src/lock/v8-codec.js'
import { GroupLockSchema, TargetStateSchema, type GroupLock, type TargetState } from '../../src/lock/v8-schema.js'
import { createGroupId } from '../../src/utils/identity.js'
import type { GroupEngineServices } from '../../src/types/group-engine.js'

let root: string
let ours: string
let incoming: string
let base: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(process.cwd(), '.group-lock-merge-'))
  ours = path.join(root, 'ours.lock')
  incoming = path.join(root, 'incoming.lock')
  base = path.join(root, 'base.lock')
})
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }) })
const id = createGroupId('shop', ['title'])
function target(patch: Partial<TargetState> = {}): TargetState {
  return TargetStateSchema.parse({ valueHash: 'a'.repeat(64), inputHash: 'b'.repeat(64), origin: 'machine', ...patch })
}
function lock(targets: Record<string, TargetState>, revision = 0): GroupLock {
  return GroupLockSchema.parse({ version: 8, revision, groups: { [id]: { targets } } })
}
async function write(file: string, value: GroupLock) { await fs.writeFile(file, serializeGroupLock(value)) }
async function read() { return parseGroupLock(await fs.readFile(ours, 'utf8'), ours) }
function options() { return { sources: [{ file: incoming, namespace: 'shop' }] } }
const context = () => ({ lockFile: ours, cwd: root })
const gitOptions = () => ({ base, ours, theirs: incoming, cwd: root })
function facade(mergeLocks: GroupEngineServices['mergeLocks']) {
  const unsupported = async (): Promise<never> => { throw new Error('Unrelated service called') }
  return composeGroupEngine({ mergeLocks, translate: unsupported, validate: unsupported, status: unsupported,
    qa: unsupported, review: unsupported, adopt: unsupported, suggestGlossary: unsupported, watch: unsupported, async stopWatch() {} })
}

describe('group lock merge persistence', () => {
  it('binds facade to real multi-locale service, retaining historical state and readonly inputs', async () => {
    const fr = target({ origin: 'human', count: true, reviewed: { valueHash: 'a'.repeat(64), policyHash: 'c'.repeat(64), checks: ['glossary'] } })
    await write(ours, lock({ en: target() }, 4))
    await write(incoming, lock({ en: target(), fr }, 800))
    const original = await fs.readFile(incoming, 'utf8')
    await fs.chmod(incoming, 0o444)
    const engine = facade(createGroupedMergeService(context()))
    expect(await engine.mergeLocks(options())).toEqual({ added: 1, unchanged: 1, conflicts: [], written: true })
    expect(await read()).toEqual(lock({ en: target(), fr }, 801))
    expect(await fs.readFile(incoming, 'utf8')).toBe(original)
    expect((await fs.readdir(root)).sort()).toEqual(['incoming.lock', 'ours.lock'])
  })

  it('keeps exact noncanonical destination bytes/revision for equal or conflicting higher counters', async () => {
    const bytes = JSON.stringify(lock({ en: target() }, 7), null, 3)
    await fs.writeFile(ours, bytes)
    await write(incoming, lock({ en: target() }, Number.MAX_SAFE_INTEGER))
    expect(await mergeGroupedLocks(context(), options())).toEqual({ added: 0, unchanged: 1, conflicts: [], written: false })
    expect(await fs.readFile(ours, 'utf8')).toBe(bytes)
    await write(incoming, lock({ en: target({ origin: 'baseline' }) }, 999))
    expect(await mergeGroupedLocks(context(), options())).toEqual({ added: 0, unchanged: 0, conflicts: [JSON.stringify([id, 'en'])], written: false })
    expect(await fs.readFile(ours, 'utf8')).toBe(bytes)
  })

  it('counts distinct pairs against original destination and preserves namespace/prototype/empty groups', async () => {
    const sourceId = createGroupId('old', ['__proto__', 0, 'constructor'])
    const emptyId = createGroupId('old', ['empty'])
    await write(incoming, { version: 8, revision: 12, groups: { [sourceId]: { targets: Object.fromEntries([['__proto__', target()]]) }, [emptyId]: { targets: {} } } })
    const sources = [{ file: incoming, namespace: 'a=b' }, { file: incoming, namespace: 'a=b' }]
    expect(await mergeGroupedLocks(context(), { sources })).toEqual({ added: 1, unchanged: 0, conflicts: [], written: true })
    expect(await read()).toEqual({ version: 8, revision: 13, groups: {
      [createGroupId('a=b', ['__proto__', 0, 'constructor'])]: { targets: Object.fromEntries([['__proto__', target()]]) },
      [createGroupId('a=b', ['empty'])]: { targets: {} },
    } })
  })

  it('preserves source order and unique conflicts without unioning states', async () => {
    const second = path.join(root, 'second.lock')
    await write(incoming, lock({ en: target({ count: true }) }, 5))
    await write(second, lock({ en: target({ origin: 'human' }) }, 88))
    const sources = [{ file: incoming, namespace: 'shop' }, { file: second, namespace: 'shop' }, { file: second, namespace: 'shop' }]
    expect(await mergeGroupedLocks(context(), { sources })).toEqual({ added: 1, unchanged: 0, conflicts: [JSON.stringify([id, 'en'])], written: true })
    expect(await read()).toEqual(lock({ en: target({ count: true }) }, 89))
  })

  it('dry read creates no directories/artifacts and does not repair pending evidence', async () => {
    await write(incoming, lock({ en: target() }, 80))
    const missing = path.join(root, 'absent', 'state.lock')
    expect(await mergeGroupedLocks({ lockFile: missing }, { ...options(), dry: true })).toMatchObject({ added: 1, written: false })
    expect(await fs.readdir(root)).toEqual(['incoming.lock'])
    await write(ours, emptyGroupLock())
    await fs.writeFile(transactionJournalPath(ours), 'user evidence')
    await expect(mergeGroupedLocks(context(), { ...options(), dry: true })).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
    expect(await fs.readFile(transactionJournalPath(ours), 'utf8')).toBe('user evidence')
  })

  it.each(['{"version":7,"entries":{}}', '{bad', '{"version":8,"revision":-1,"groups":{}}'])('rejects unsupported/invalid input with explicit rebuild guidance: %s', async bytes => {
    await fs.writeFile(incoming, bytes)
    await expect(mergeGroupedLocks(context(), options())).rejects.toMatchObject({ message: expect.stringContaining('rebuild/adopt'), exitCode: 2 })
    expect(await fs.readdir(root)).toEqual(['incoming.lock'])
  })

  it('rejects unsafe changed revision before journal/state writes', async () => {
    await write(incoming, lock({ en: target() }, Number.MAX_SAFE_INTEGER))
    await expect(mergeGroupedLocks(context(), options())).rejects.toMatchObject({ code: 'LOCK_INVALID_SCHEMA' })
    expect(await fs.readdir(root)).toEqual(['incoming.lock'])
  })

  it.each(['source', 'destination'] as const)('refuses original %s byte changes before commit', async resource => {
    await write(ours, emptyGroupLock())
    await write(incoming, lock({ en: target() }, 44))
    const changed = resource === 'source' ? incoming : ours
    const bytes = 'user edit'
    await expect(mergeGroupedLocks({ ...context(), transactionBarrier: async point => {
      if (point === 'staged') await fs.writeFile(changed, bytes)
    } }, options())).rejects.toMatchObject({ code: resource === 'source' ? 'SOURCE_CHANGED' : 'LOCK_CHANGED' })
    expect(await fs.readFile(changed, 'utf8')).toBe(bytes)
    expect((await fs.readdir(root)).sort()).toEqual(['incoming.lock', 'ours.lock'])
  })

  it.each(['prepared', 'after-replace', 'committed'] as const)('retains %s interruption evidence and recovers on restart/second restart', async boundary => {
    await write(ours, emptyGroupLock())
    await write(incoming, lock({ en: target(), fr: target() }, 88))
    const interrupted = await mergeGroupedLocks({ ...context(), transactionBarrier: point => {
      if (point === boundary) throw new Error('private filesystem detail')
    } }, options())
    expect(interrupted).toMatchObject({ written: boundary === 'committed', diagnostics: [{ code: 'RECOVERY_REQUIRED' }] })
    expect(JSON.stringify(interrupted)).not.toContain('private filesystem')
    expect(await fs.stat(transactionJournalPath(ours))).toBeDefined()
    expect(await mergeGroupedLocks(context(), options())).toEqual({ added: 0, unchanged: 2, conflicts: [], written: false })
    expect((await read()).revision).toBe(89)
    expect(await mergeGroupedLocks(context(), options())).toMatchObject({ unchanged: 2, written: false })
    expect((await fs.readdir(root)).sort()).toEqual(['incoming.lock', 'ours.lock'])
  })

  it('retains durable written receipt when actual backup cleanup fails', async () => {
    await write(ours, emptyGroupLock())
    await write(incoming, lock({ en: target() }, 6))
    const remove = fs.rm.bind(fs)
    let failed = false
    vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (!failed && String(file).endsWith('.backup')) {
        failed = true
        throw new Error('private cleanup error')
      }
      return remove(file, options)
    })
    expect(await mergeGroupedLocks(context(), options())).toMatchObject({ written: true, diagnostics: [{ code: 'RECOVERY_REQUIRED' }] })
    expect((await read()).revision).toBe(7)
    vi.restoreAllMocks()
    expect(await mergeGroupedLocks(context(), options())).toMatchObject({ unchanged: 1, written: false })
  })

  it('never guards external read-only source directories', async () => {
    const directory = path.join(root, 'readonly')
    await fs.mkdir(directory)
    incoming = path.join(directory, 'input.lock')
    await write(incoming, lock({ en: target() }, 1))
    await fs.chmod(directory, 0o555)
    try {
      expect(await mergeGroupedLocks({ ...context(), transactionBarrier: async () => {
        expect(await fs.readdir(directory)).toEqual(['input.lock'])
      } }, options())).toMatchObject({ added: 1, written: true })
    } finally { await fs.chmod(directory, 0o755) }
  })

  it('keeps unknown user edits and pending recovery evidence untouched', async () => {
    await write(ours, emptyGroupLock())
    await write(incoming, lock({ en: target() }, 2))
    await mergeGroupedLocks({ ...context(), transactionBarrier: point => { if (point === 'prepared') throw new Error('interrupt') } }, options())
    await fs.writeFile(ours, 'user edit')
    const evidence = await fs.readFile(transactionJournalPath(ours), 'utf8')
    await expect(mergeGroupedLocks(context(), options())).rejects.toMatchObject({ code: 'RECOVERY_CONFLICT', exitCode: 3 })
    expect(await fs.readFile(ours, 'utf8')).toBe('user edit')
    expect(await fs.readFile(transactionJournalPath(ours), 'utf8')).toBe(evidence)
  })
})

describe('config-free grouped Git artifact callable', () => {
  it('handles empty ancestor and multi-locale high revisions writing only ours', async () => {
    await fs.writeFile(base, '')
    await write(ours, lock({ en: target() }, 3))
    await write(incoming, lock({ fr: target() }, 100))
    await fs.writeFile(path.join(root, 'lexaflow.config.ts'), 'throw new Error("must not load")')
    const before = await fs.readFile(incoming, 'utf8')
    expect(await mergeGroupedGitArtifacts(gitOptions())).toEqual({ exitCode: 0, conflicts: [], written: true, diagnostics: [] })
    expect(await read()).toEqual(lock({ en: target(), fr: target() }, 101))
    expect(await fs.readFile(base, 'utf8')).toBe('')
    expect(await fs.readFile(incoming, 'utf8')).toBe(before)
    expect((await fs.readdir(root)).sort()).toEqual(['base.lock', 'incoming.lock', 'lexaflow.config.ts', 'ours.lock'])
  })

  it('keeps ours bytes/revision and reports canonical conflicts with protocol1', async () => {
    await write(base, lock({ en: target() }, 1))
    const bytes = JSON.stringify(lock({ en: target({ origin: 'human' }) }, 10))
    await fs.writeFile(ours, bytes)
    await write(incoming, lock({ en: target({ count: true }) }, 100))
    expect(await mergeGroupedGitArtifacts(gitOptions())).toEqual({ exitCode: 1, conflicts: [JSON.stringify([id, 'en'])], written: false, diagnostics: [] })
    expect(await fs.readFile(ours, 'utf8')).toBe(bytes)
  })

  it.each(['base', 'theirs'] as const)('CAS refuses changed %s with protocol2 and safe diagnostic', async selected => {
    await fs.writeFile(base, '')
    await write(ours, emptyGroupLock())
    const bytes = await fs.readFile(ours, 'utf8')
    await write(incoming, lock({ en: target() }, 1))
    const result = await mergeGroupedGitArtifacts(gitOptions(), { transactionBarrier: async point => {
      if (point === 'staged') await fs.writeFile(selected === 'base' ? base : incoming, 'changed')
    } })
    expect(result).toMatchObject({ exitCode: 2, written: false, diagnostics: [{ code: 'SOURCE_CHANGED' }] })
    expect(await fs.readFile(ours, 'utf8')).toBe(bytes)
  })

  it.each(['ours', 'theirs'] as const)('rejects unsupported %s without replacing the destination', async selected => {
    await fs.writeFile(base, '')
    await write(ours, emptyGroupLock())
    await write(incoming, lock({ en: target() }, 1))
    await fs.writeFile(selected === 'ours' ? ours : incoming, '{"version":7,"entries":{}}')
    const bytes = await fs.readFile(ours, 'utf8')
    expect(await mergeGroupedGitArtifacts(gitOptions())).toMatchObject({ exitCode: 2, written: false, diagnostics: [{ code: 'LOCK_UNSUPPORTED_VERSION', message: expect.stringContaining('rebuild/adopt') }] })
    expect(await fs.readFile(ours, 'utf8')).toBe(bytes)
  })

  it('returns protocol2 with durable written outcome after committed cleanup fault', async () => {
    await fs.writeFile(base, '')
    await write(ours, emptyGroupLock())
    await write(incoming, lock({ en: target() }, 8))
    const result = await mergeGroupedGitArtifacts(gitOptions(), { transactionBarrier: point => {
      if (point === 'committed') throw new Error('private disk error')
    } })
    expect(result).toMatchObject({ exitCode: 2, written: true, diagnostics: [{ code: 'RECOVERY_REQUIRED' }] })
    expect((await read()).revision).toBe(9)
    expect(await mergeGroupedGitArtifacts(gitOptions())).toMatchObject({ exitCode: 0, written: false })
  })
})
