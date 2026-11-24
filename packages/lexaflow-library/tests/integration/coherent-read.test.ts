import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildDefaultConfig } from '../../src/config/defaults.js'
import { readInspectionSnapshot, type InspectionRequest } from '../../src/core/inspection-snapshot.js'
import { withWriteResources } from '../../src/lock/coordinator.js'
import { recoverPendingTransaction } from '../../src/lock/recovery.js'
import { commitGroupTransaction, transactionJournalPath, TransactionJournalSchema, type GroupTransactionPlan } from '../../src/lock/transaction.js'
import { emptyGroupLock, serializeGroupLock } from '../../src/lock/v8-codec.js'

let root: string
let source: string
let output: string
let lock: string
let request: InspectionRequest
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.coherent-read-'))
  source = join(root, 'de.json')
  output = join(root, 'en.json')
  lock = join(root, '.lexaflow-lock.json')
  await writeFile(source, '{"hello":"Hallo"}')
  await writeFile(output, '{"hello":"Hello"}')
  request = {
    cwd: root, sources: [{ file: source, namespace: '' }], mode: 'require-current-lock',
    config: { ...buildDefaultConfig(), adapter: 'fixture', sourceLocale: 'de', targetLocales: ['en'], outputDir: root },
  }
})
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }) })
async function tree() {
  const names = (await readdir(root, { recursive: true })).sort()
  return Promise.all(names.map(async name => {
    try { return [name, (await readFile(join(root, name))).toString('base64')] }
    catch { return [name, '<directory>'] }
  }))
}
async function projectPlan(sourceOnly = false): Promise<GroupTransactionPlan> {
  await writeFile(lock, serializeGroupLock(emptyGroupLock()))
  const file = sourceOnly ? source : output
  return { locale: sourceOnly ? null : 'en', sources: [],
    outputs: [{ kind: 'authoring', snapshot: { file, hash: hash(await readFile(file)) }, bytes: sourceOnly ? '{"hello":"Neu"}' : '{"hello":"New"}' }],
    project: { snapshot: { file: lock, hash: hash(await readFile(lock)) }, expectedRevision: 0 } }
}
async function leaveJournal() {
  const plan = await projectPlan()
  const stopped = new Error('Owned fixture stop')
  await expect(commitGroupTransaction({ ...plan, barrier: point => { if (point === 'prepared') throw stopped } })).rejects.toBe(stopped)
  return { anchor: lock, projectLockPath: lock, resources: [lock, output] }
}

describe('coherent read-only inspection', () => {
  it.each([null, '{', '{"version":7,"entries":{}}', '{"version":9}', '{"version":8}'])('validates without trusting lock %s', async raw => {
    if (raw !== null) await writeFile(lock, raw)
    const before = await tree()
    const result = await readInspectionSnapshot({ ...request, mode: 'lock-independent-validation' })
    expect(result.sources[0]?.catalog.entries[0]?.value).toBe('Hallo')
    expect(result.outputs[0]?.groups[0]).toMatchObject({ observedValue: 'Hello', valid: true })
    expect(result.lock.bytes === null ? null : Buffer.from(result.lock.bytes).toString()).toBe(raw)
    expect(result.lock.status).toBe(raw === null ? 'absent' : raw.includes('"version":7') || raw.includes('"version":9') ? 'unsupported' : 'invalid')
    if (result.lock.status === 'absent') expect(result.lock.value).toEqual(emptyGroupLock())
    else expect(result.lock).not.toHaveProperty('value')
    expect(await tree()).toEqual(before)
  })
  it.each(['{', '{"version":7}', '{"version":8}'])('freshness rejects present invalid lock %s', async bytes => {
    await writeFile(lock, bytes)
    const before = await tree()
    await expect(readInspectionSnapshot(request)).rejects.toMatchObject({ code: bytes.includes('7') ? 'LOCK_UNSUPPORTED_VERSION' : bytes === '{' ? 'LOCK_INVALID_JSON' : 'LOCK_INVALID_SCHEMA' })
    expect(await tree()).toEqual(before)
  })
  it('preserves raw bytes, diagnostics and structural human/raw observations without constructing adapters', async () => {
    const factory = vi.fn(() => { throw new Error('Provider constructed') })
    await writeFile(lock, '{ "version":8, "revision":4, "groups":{} }\n')
    await writeFile(source, '{"hello":"Hallo {name}","opaque":{"$value":"漢字","$raw":true}}')
    await writeFile(output, '{"hello":42,"opaque":"漢字"}')
    const config = { ...buildDefaultConfig(), adapter: { name: 'fixture', translateBatch: factory, checkStatus: factory, validateConfig: factory }, sourceLocale: 'de', targetLocales: ['en'], outputDir: root }
    const before = await tree()
    const result = await readInspectionSnapshot({ ...request, config })
    expect(result.lock.status).toBe('current')
    expect(Buffer.from(result.lock.bytes ?? []).toString()).toContain('"revision":4')
    expect(result.outputs[0]?.groups).toMatchObject([{ valid: false }, { valid: true, observedValue: '漢字' }])
    expect(result.outputs[0]?.diagnostics).toContainEqual(expect.objectContaining({ code: 'OUTPUT_VALUE_INVALID' }))
    expect(factory).not.toHaveBeenCalled()
    expect(await tree()).toEqual(before)
  })
  it.each([false, true])('retries a completed project transaction (sourceOnly=%s)', async sourceOnly => {
    const plan = await projectPlan(sourceOnly)
    let committed = false
    let reads = 0
    const result = await readInspectionSnapshot({ ...request, io: { readFile: async file => {
      const bytes = await readFile(file)
      if (file === source) {
        reads++
        if (!committed) { committed = true; await commitGroupTransaction(plan) }
      }
      return bytes
    } } })
    expect(reads).toBeGreaterThanOrEqual(3)
    expect(result.lock.status === 'current' && result.lock.value.revision).toBe(1)
    expect(result.sources[0]?.catalog.entries[0]?.value).toBe(sourceOnly ? 'Neu' : 'Hallo')
    expect(result.outputs[0]?.groups[0]?.observedValue).toBe(sourceOnly ? 'Hello' : 'New')
  })
  it.each(['source', 'output'])('retries config-free import changing %s without a project revision', async resource => {
    const file = resource === 'source' ? source : output
    let changed = false
    const result = await readInspectionSnapshot({ ...request, io: { readFile: async reading => {
      const bytes = await readFile(reading)
      if (reading === file && !changed) {
        changed = true
        await commitGroupTransaction({ locale: null, project: null, sources: [], outputs: [{ kind: 'authoring',
          snapshot: { file, hash: hash(bytes) }, bytes: '{"hello":"Imported"}' }] })
      }
      return bytes
    } } })
    expect(result.lock.status).toBe('absent')
    const captured = resource === 'source' ? result.sources[0]?.snapshot : result.outputs[0]
    expect(captured?.hash).toBe(hash(await readFile(file)))
    expect(captured?.content).toBe('{"hello":"Imported"}')
    expect(result.sources[0]?.catalog.entries[0]?.value).toBe(resource === 'source' ? 'Imported' : 'Hallo')
  })
  it('bounds retries to three attempts and never replaces the hash paired with old source data', async () => {
    let reads = 0
    await expect(readInspectionSnapshot({ ...request, io: { readFile: async file => {
      const bytes = await readFile(file)
      if (file === source) {
        reads++
        await commitGroupTransaction({ locale: null, project: null, sources: [], outputs: [{ kind: 'authoring',
          snapshot: { file, hash: hash(bytes) }, bytes: JSON.stringify({ hello: `Value ${reads}` }) }] })
      }
      return bytes
    } } })).rejects.toMatchObject({ code: 'CONCURRENT_MODIFICATION' })
    expect(reads).toBe(6)
  })
  it('requires recovery for a stable released journal, preserving every byte', async () => {
    await leaveJournal()
    const before = await tree()
    await expect(readInspectionSnapshot(request)).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
    expect(await tree()).toEqual(before)
  })
  it('refuses an active transaction at a replacement barrier without waiting or writing', async () => {
    const plan = await projectPlan()
    await commitGroupTransaction({ ...plan, barrier: async point => {
      if (point !== 'after-replace') return
      const before = await tree()
      await expect(readInspectionSnapshot(request)).rejects.toMatchObject({ code: 'CONCURRENT_MODIFICATION' })
      expect(await tree()).toEqual(before)
    } })
    expect((await readInspectionSnapshot(request)).outputs[0]?.groups[0]?.observedValue).toBe('New')
  })
  it('refuses a config-free source import at its transaction barrier', async () => {
    await commitGroupTransaction({ locale: null, project: null, sources: [], outputs: [{ kind: 'authoring',
      snapshot: { file: source, hash: hash(await readFile(source)) }, bytes: '{"hello":"Imported"}' }],
      barrier: async point => {
        if (point !== 'after-replace') return
        const before = await tree()
        await expect(readInspectionSnapshot(request)).rejects.toMatchObject({ code: 'CONCURRENT_MODIFICATION' })
        expect(await tree()).toEqual(before)
      } })
  })
  it('refuses an active recovery after its journal owner is rebound', async () => {
    const scope = await leaveJournal()
    await recoverPendingTransaction({ ...scope, barrier: async point => {
      if (point !== 'before-cleanup') return
      const before = await tree()
      await expect(readInspectionSnapshot(request)).rejects.toMatchObject({ code: 'CONCURRENT_MODIFICATION' })
      expect(await tree()).toEqual(before)
    } })
  })
  it('uses current recovery guards when a new owner holds an abandoned journal', async () => {
    const scope = await leaveJournal()
    await withWriteResources(scope.resources, async () => {
      const before = await tree()
      await expect(readInspectionSnapshot(request)).rejects.toMatchObject({ code: 'CONCURRENT_MODIFICATION' })
      expect(await tree()).toEqual(before)
    })
    await recoverPendingTransaction(scope)
    expect((await readInspectionSnapshot(request)).outputs[0]?.groups[0]?.observedValue).toBe('New')
  })
  it('retries full lock bytes changing without a revision change', async () => {
    await writeFile(lock, serializeGroupLock(emptyGroupLock()))
    let changed = false
    const result = await readInspectionSnapshot({ ...request, io: { readFile: async file => {
      const bytes = await readFile(file)
      if (file === source && !changed) {
        changed = true
        await writeFile(lock, '{ "version":8, "revision":0, "groups":{} }')
      }
      return bytes
    } } })
    expect(Buffer.from(result.lock.bytes ?? []).toString()).toBe('{ "version":8, "revision":0, "groups":{} }')
  })
  it('validates source syntax even without target locales or a supported lock', async () => {
    await writeFile(lock, '{"version":7}')
    await writeFile(source, '{"hello":{"$one":"","$other":"Other"}}')
    const result = await readInspectionSnapshot({ ...request, mode: 'lock-independent-validation',
      config: { ...buildDefaultConfig(), adapter: 'fixture', sourceLocale: 'de', targetLocales: [], outputDir: root } })
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'SOURCE_MESSAGE_INVALID', severity: 'error' }))
  })
  it('validates present output syntax for an empty source catalog', async () => {
    await writeFile(source, '{}')
    await writeFile(output, '{')
    await expect(readInspectionSnapshot({ ...request, mode: 'lock-independent-validation' })).rejects.toMatchObject({ code: 'OUTPUT_INVALID' })
  })
  it('retries transient invalid captured output after a finished import', async () => {
    await writeFile(output, '{')
    let changed = false
    const result = await readInspectionSnapshot({ ...request, io: { readFile: async file => {
      const bytes = await readFile(file)
      if (file === output && !changed) {
        changed = true
        await commitGroupTransaction({ locale: null, project: null, sources: [], outputs: [{ kind: 'authoring',
          snapshot: { file, hash: hash(bytes) }, bytes: '{"hello":"Recovered"}' }] })
      }
      return bytes
    } } })
    expect(result.outputs[0]?.groups[0]?.observedValue).toBe('Recovered')
  })
  it('refuses unknown owner liveness without cleanup', async () => {
    const scope = await leaveJournal()
    await withWriteResources(scope.resources, async () => {
      const before = await tree()
      const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('Denied'), { code: 'EPERM' }) })
      try { await expect(readInspectionSnapshot(request)).rejects.toMatchObject({ code: 'CONCURRENT_MODIFICATION' }) }
      finally { probe.mockRestore() }
      expect(await tree()).toEqual(before)
    })
  })
  it('refuses malformed journal evidence without cleanup', async () => {
    await writeFile(transactionJournalPath(lock), '{')
    const before = await tree()
    await expect(readInspectionSnapshot(request)).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
    expect(await tree()).toEqual(before)
  })
  it('detects dead guarded owners using only an owned fixture PID', async () => {
    await leaveJournal()
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'])
    await once(child, 'exit')
    if (child.pid === undefined) throw new Error('Missing fixture PID')
    const journal = TransactionJournalSchema.parse(JSON.parse(await readFile(transactionJournalPath(lock), 'utf8')))
    const deadOwner = { ...journal.owner, pid: child.pid }
    await withWriteResources([output], async lease => {
      const { writeResourceGuardPath } = await import('../../src/lock/coordinator.js')
      const guard = writeResourceGuardPath(output)
      const [ownerFile] = await readdir(guard)
      if (!ownerFile) throw new Error('Missing fixture guard')
      const original = await readFile(join(guard, ownerFile))
      const replacement = `${deadOwner.pid}-${deadOwner.token}.owner`
      const { rename } = await import('node:fs/promises')
      await rename(join(guard, ownerFile), join(guard, replacement))
      await writeFile(join(guard, replacement), JSON.stringify(deadOwner))
      try {
        const before = await tree()
        await expect(readInspectionSnapshot(request)).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
        expect(await tree()).toEqual(before)
      } finally {
        await rename(join(guard, replacement), join(guard, ownerFile))
        await writeFile(join(guard, ownerFile), original)
      }
      expect(lease.owner.pid).toBe(process.pid)
    })
  })
})
