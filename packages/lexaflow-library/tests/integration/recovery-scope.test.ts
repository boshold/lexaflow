import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { createProviderReceipt, providerReceiptSuffix } from '../../src/core/provider-receipt.js'
import { inspectGroupedProviderCost, inspectGroupedRecovery, recoverGroupedTransaction } from '../../src/index.js'
import { canonicalWriteResource, withWriteResources } from '../../src/lock/coordinator.js'
import { cleanupProjects, project } from './project-fixture.js'

afterEach(cleanupProjects)

async function interrupted() {
  const f = await project({ hello: 'Hello' }, { de: {}, fr: {} })
  f.context.transactionBarrier = async (point, journal) => {
    if (point === 'after-replace' && journal.locale === 'fr') throw new Error('simulated crash')
  }
  const result = await runGroupedPipeline(f.context)
  expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'RECOVERY_REQUIRED' })]))
  delete f.context.transactionBarrier
  return f
}

describe('recovery outside the current config scope', () => {
  it('preserves unknown charges through repeat recovery and requires explicit acknowledgement to retry', async () => {
    const f = await project({ hello: 'Hello' }, { de: {} }, { lockFile: 'state/lock.json' })
    const scope = { cwd: f.cwd, config: f.config }
    const receipt = join(f.cwd, 'state', 'lock.json.lexaflow-provider-pending')
    await mkdir(join(f.cwd, 'state'))
    await writeFile(receipt, '')
    expect(await inspectGroupedProviderCost(scope)).toBe(true)
    expect(await runGroupedPipeline(f.context)).toMatchObject({ pending: 1, diagnostics: [{ code: 'PROVIDER_COST_UNKNOWN', severity: 'error' }] })
    expect(f.calls).toHaveLength(0)
    expect(await recoverGroupedTransaction(scope)).toEqual({ recovered: false, outcome: 'none', revision: null, providerCost: 'unknown' })
    const other = { ...scope, config: { ...f.config, lockFile: 'state/other.json' } }
    expect(await recoverGroupedTransaction(other, { acknowledgeProviderCost: true })).not.toHaveProperty('providerCost')
    expect(await inspectGroupedProviderCost(scope)).toBe(true)
    expect(await recoverGroupedTransaction(scope, { acknowledgeProviderCost: true })).toHaveProperty('providerCost', 'acknowledged')
    expect(await inspectGroupedProviderCost(scope)).toBe(false)
    expect(await recoverGroupedTransaction(scope, { acknowledgeProviderCost: true })).not.toHaveProperty('providerCost')
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 1 })
    expect(f.calls).toHaveLength(1)
    expect(await inspectGroupedProviderCost(scope)).toBe(false)
    await writeFile(receipt, '')
    expect(await runGroupedPipeline(f.context)).toMatchObject({ pending: 0, diagnostics: [{ code: 'PROVIDER_COST_UNKNOWN', severity: 'warning' }] })
    expect(f.calls).toHaveLength(1)
    await writeFile(receipt, 'User data')
    await expect(recoverGroupedTransaction(scope, { acknowledgeProviderCost: true })).rejects.toThrow('Unexpected file')
    expect(await readFile(receipt, 'utf8')).toBe('User data')
  })

  it('blocks mixed paid work before adapter setup but allows explicitly selected local values', async () => {
    const f = await project({ localBlank: ' ', localRaw: { $raw: true, $value: 'Brand' }, paid: 'Charge' }, { de: {} })
    const scope = { cwd: f.cwd, config: f.config }
    const createAdapter = vi.fn(() => f.adapter)
    const context = { ...f.context, createAdapter }
    await createProviderReceipt(f.lockFile)
    const output = join(f.cwd, 'out/de.json')
    const before = await readFile(output)

    const blocked = await runGroupedPipeline(context)
    expect(blocked).toMatchObject({ translated: 0, pending: 3, failed: 0, sourceFilesWritten: 0,
      diagnostics: [{ code: 'PROVIDER_COST_UNKNOWN', severity: 'error' }] })
    expect(createAdapter).not.toHaveBeenCalled()
    expect(await readFile(output)).toEqual(before)
    await expect(readFile(f.lockFile)).rejects.toMatchObject({ code: 'ENOENT' })

    const local = await runGroupedPipeline(context, { keys: 'local*' })
    expect(local).toMatchObject({ translated: 2, pending: 0, failed: 0,
      diagnostics: [{ code: 'PROVIDER_COST_UNKNOWN', severity: 'warning' }] })
    expect(createAdapter).not.toHaveBeenCalled()
    expect(await f.read()).toEqual({ localBlank: ' ', localRaw: 'Brand' })
    expect(await readFile(f.lockFile + providerReceiptSuffix, 'utf8')).toBe('')

    expect(await recoverGroupedTransaction(scope, { acknowledgeProviderCost: true })).toMatchObject({ providerCost: 'acknowledged' })
    expect(await runGroupedPipeline(context)).toMatchObject({ translated: 1, pending: 0, failed: 0 })
    expect(f.calls.map(request => request.texts.map(text => text.value))).toEqual([['Charge']])
    expect(await f.read()).toEqual({ localBlank: ' ', localRaw: 'Brand', paid: 'DE Charge' })
    expect(await inspectGroupedProviderCost(scope)).toBe(false)
  })

  it.each(['cancel', 'disconnect', 'deadline'] as const)('blocks replay when a dispatched request loses settlement on %s', async mode => {
    const f = await project({ text: 'Charge' }, { de: {} })
    const abort = new AbortController()
    f.respond(async request => {
      if (mode === 'cancel') abort.abort()
      if (mode === 'deadline') await new Promise<void>(done => request.signal?.addEventListener('abort', () => done(), { once: true }))
      throw Object.assign(new Error('Disconnected'), { code: 'ECONNRESET' })
    })
    const first = await runGroupedPipeline(f.context, mode === 'deadline' ? { deadlineAt: Date.now() + 2000 } : { signal: abort.signal })
    expect(first.diagnostics).toContainEqual(expect.objectContaining({ code: 'PROVIDER_COST_UNKNOWN' }))
    expect((await runGroupedPipeline(f.context)).diagnostics).toContainEqual(expect.objectContaining({ code: 'PROVIDER_COST_UNKNOWN', severity: 'error' }))
    expect(f.calls).toHaveLength(1)
  })

  it.each([{ code: 'ENOTFOUND' }, { statusCode: 401 }])('permits retries of unsent or rejected requests', async fields => {
    const f = await project({ text: 'Charge' }, { de: {} })
    f.respond(() => { throw Object.assign(new Error('Rejected'), fields) })
    for (let i = 0; i < 2; i++) {
      const result = await runGroupedPipeline(f.context)
      expect(result.failed).toBe(1)
      expect(result.diagnostics.some(issue => issue.code === 'PROVIDER_COST_UNKNOWN')).toBe(false)
    }
    expect(f.calls).toHaveLength(2)
  })

  it('a mutating run recovers a journal whose locale was removed from the config', async () => {
    const f = await interrupted()
    const config = { ...f.config, targetLocales: ['de'] }
    expect(await runGroupedPipeline({ ...f.context, config })).toMatchObject({ failed: 0 })
    expect((await readdir(f.cwd)).filter(name => name.includes('transaction'))).toEqual([])
    expect(await f.read('fr')).toEqual({ hello: 'FR Hello' })
    expect((await f.lock()).groups['["",["hello"]]']?.targets.fr?.origin).toBe('machine')
  })

  it('inspects and recovers explicitly through the library API', async () => {
    const f = await interrupted()
    const config = { ...f.config, targetLocales: ['de'], output: { path: '{outputDir}/moved/{locale}.json' } }
    expect(await inspectGroupedRecovery({ config, cwd: f.cwd })).toMatchObject({ outcome: 'after', ownerStatus: 'released', journal: { locale: 'fr' } })
    expect(await recoverGroupedTransaction({ config, cwd: f.cwd })).toMatchObject({ recovered: true, outcome: 'after' })
    expect(await inspectGroupedRecovery({ config, cwd: f.cwd })).toBeNull()
    expect(await recoverGroupedTransaction({ config, cwd: f.cwd })).toMatchObject({ recovered: false, outcome: 'none' })
    expect(await f.read('fr')).toEqual({ hello: 'FR Hello' })
  })

  it('preserves the journal and provider receipt when explicit recovery is cancelled waiting for an output', async () => {
    const f = await interrupted()
    const scope = { config: { ...f.config, targetLocales: ['de'] }, cwd: f.cwd }
    const receipt = `${f.lockFile}.lexaflow-provider-pending`
    await writeFile(receipt, '')
    const pending = await inspectGroupedRecovery(scope)
    expect(pending).toMatchObject({ outcome: 'after', journal: { locale: 'fr' } })
    const abort = new AbortController()
    const output = await canonicalWriteResource(join(f.cwd, 'out', 'fr.json'))

    await withWriteResources([output], async () => {
      const resourcesWaitedFor: string[] = []
      await expect(recoverGroupedTransaction(scope, {
        acknowledgeProviderCost: true, signal: abort.signal, timeoutMs: 0,
        onWait: resource => {
          resourcesWaitedFor.push(resource)
          abort.abort()
        },
      })).rejects.toThrow('Write acquisition cancelled')
      expect(resourcesWaitedFor).toEqual([output])
    })
    expect(await inspectGroupedRecovery(scope)).toEqual(pending)
    expect(await inspectGroupedProviderCost(scope)).toBe(true)
    expect(await recoverGroupedTransaction(scope, { acknowledgeProviderCost: true })).toMatchObject({
      recovered: true, outcome: 'after', providerCost: 'acknowledged',
    })
    expect(await inspectGroupedRecovery(scope)).toBeNull()
    expect(await inspectGroupedProviderCost(scope)).toBe(false)
    expect(await f.read('fr')).toEqual({ hello: 'FR Hello' })
  })

  it('recovers explicitly when the lock file is not in the directory of the outputs', async () => {
    const f = await project({ hello: 'Hello' }, { de: {}, fr: {} }, { lockFile: 'state/lock.json' })
    await mkdir(join(f.cwd, 'state'))
    f.context.transactionBarrier = async (point, journal) => {
      if (point === 'after-replace' && journal.locale === 'fr') throw new Error('simulated crash')
    }
    expect((await runGroupedPipeline(f.context)).diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'RECOVERY_REQUIRED' })]))
    expect(await inspectGroupedRecovery({ config: f.config, cwd: f.cwd })).toMatchObject({ outcome: 'after', journal: { locale: 'fr' } })
    expect(await recoverGroupedTransaction({ config: f.config, cwd: f.cwd })).toMatchObject({ recovered: true, outcome: 'after' })
    expect(await f.read('fr')).toEqual({ hello: 'FR Hello' })
  })

  it.each(['absolute', 'parent'] as const)('refuses a journal that names a %s path outside the project directory', async (kind) => {
    const f = await interrupted()
    const outside = await mkdtemp(join(tmpdir(), 'lexaflow-outside-'))
    try {
      const journalFile = (await readdir(f.cwd)).find(name => name.endsWith('.lexaflow-transaction.json'))
      if (journalFile === undefined) throw new Error('missing journal')
      const journalPath = join(f.cwd, journalFile)
      const journal = z.looseObject({ id: z.string(), resources: z.array(z.looseObject({ path: z.string() })) }).parse(JSON.parse(await readFile(journalPath, 'utf8')))
      const target = kind === 'absolute' ? join(outside, '.npmrc') : `${f.cwd}/../${outside.split('/').at(-1)}/.npmrc`
      const resource = journal.resources.find(item => item.path.endsWith('fr.json'))
      if (resource === undefined) throw new Error('missing fr resource')
      Object.assign(resource, { path: target, stagedPath: `${target}.lexaflow-${journal.id}.stage`, backupPath: null, beforeHash: null })
      await writeFile(journalPath, JSON.stringify(journal))
      await writeFile(join(outside, `.npmrc.lexaflow-${journal.id}.stage`), 'token=stolen')
      const result = await runGroupedPipeline({ ...f.context, config: { ...f.config, targetLocales: ['de'] } }).catch((error: unknown) => error)
      expect(result instanceof Error ? result.message : JSON.stringify(result)).toMatch(kind === 'absolute' ? /RECOVERY_CONFLICT .*outside the project directory/ : /RECOVERY_CONFLICT .*Malformed transaction journal/)
      expect((await readdir(outside)).sort()).toEqual([`.npmrc.lexaflow-${journal.id}.stage`])
    } finally { await rm(outside, { recursive: true, force: true }) }
  })

  it('fails fast instead of waiting when an outside resource is held while the run holds its own guards', async () => {
    const f = await interrupted()
    const config = { ...f.config, targetLocales: ['de'] }
    const started = performance.now()
    const outcome = await withWriteResources([join(f.cwd, 'out/fr.json')], () => runGroupedPipeline({ ...f.context, config }).then(() => 'recovered', (error: unknown) => error instanceof Error ? error.name : 'error'))
    expect(outcome).not.toBe('recovered')
    expect(performance.now() - started).toBeLessThan(5000)
    expect(await runGroupedPipeline({ ...f.context, config })).toMatchObject({ failed: 0 })
    expect(await f.read('fr')).toEqual({ hello: 'FR Hello' })
  })
})
