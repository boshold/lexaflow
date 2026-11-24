import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runGroupedPipeline, type GroupedPipelineContext } from '../../src/core/grouped-pipeline.js'
import { batchStatePath, writeBatchState } from '../../src/core/batch-state.js'
import type { AdapterBatchSupport, BatchPrepareResult, TranslationAdapter, TranslateBatchRequest } from '../../src/types/adapter.js'

vi.mock('../../src/utils/logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() }) }))
const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

const prepared = (patch: Partial<BatchPrepareResult> = {}): BatchPrepareResult => ({
  submitted: 2, resumed: 0, replayable: 2, counts: { succeeded: 2, errored: 0, canceled: 0, expired: 0, dropped: 0, unused: 0 }, costUsd: 0.01, ...patch,
})

async function fixture(overrides: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(resolve('.grouped-batch-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify({ shelf: 'Shelf', loans: 'Loans' }))
  const config = { sourceLocale: 'en', targetLocales: ['de', 'fr'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'custom-test', ...overrides }
  const order: string[] = []
  const calls: TranslateBatchRequest[] = []
  const batch: AdapterBatchSupport = {
    prepare: vi.fn<AdapterBatchSupport['prepare']>(async request => {
      order.push(`prepare ${request.requests.map(item => item.targetLocale).join(',')}`)
      return prepared()
    }),
    cancel: vi.fn(async () => 'Batch record discarded'),
    finish: vi.fn(async (_file: string, settled: ReadonlySet<string>) => {
      order.push(`finish ${[...settled].join(',')}`)
      return true
    }),
  }
  const adapter: TranslationAdapter = {
    name: 'custom-test', validateConfig: vi.fn(), checkStatus: vi.fn(async () => ({ available: true })), batch,
    translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async request => {
      order.push(`translate ${request.targetLocale}`)
      calls.push(request)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale} ${text.value}` })) }
    }),
  }
  const context: GroupedPipelineContext = { cwd, config, sources: [{ file: 'source.json', namespace: '' }], createAdapter: vi.fn(() => adapter) }
  return { cwd, adapter, batch, order, calls, context, stateFile: batchStatePath(join(cwd, 'lexaflow.lock.json')) }
}

async function recordBatch(stateFile: string): Promise<void> {
  await writeBatchState(stateFile, { version: 1, provider: 'anthropic', model: 'claude-sonnet-5-5', endpointHash: 'e'.repeat(64),
    batches: [{ id: 'msgbatch_1', status: 'in_progress', submittedAt: '2026-11-19T10:00:00.000Z', requests: [{ customId: 'lf-de-1-abc', locale: 'de', bodyHash: 'a'.repeat(64), items: ['a'.repeat(16)] }] }] })
}

describe('grouped pipeline with Message Batches', () => {
  it('does not create empty batches for raw and blank output', async () => {
    const f = await fixture()
    await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ blank: ' ', raw: { $raw: true, $value: 'Brand' } }))
    const result = await runGroupedPipeline(f.context, { batch: true, batchAdopt: 'msgbatch_not_needed' })
    expect(result).toMatchObject({ translated: 4, pending: 0, failed: 0, sourceFilesWritten: 1 })
    expect(result.batch).toBeUndefined()
    expect(f.context.createAdapter).not.toHaveBeenCalled()
    expect(f.order).toEqual([])
    expect(JSON.parse(await readFile(join(f.cwd, 'out/fr.json'), 'utf8'))).toEqual({ blank: ' ', raw: 'Brand' })
  })

  it.each(['batch', 'cancel'] as const)('rejects %s with a non-Anthropic provider without provider work', async action => {
    const f = await fixture({ ai: { provider: 'google' } })
    const options = action === 'batch' ? { batch: true } : { batchAction: action }
    await expect(runGroupedPipeline(f.context, options)).rejects.toMatchObject({
      code: 'BATCH_UNSUPPORTED', file: f.stateFile, message: 'Message Batches need ai.provider anthropic',
    })
    expect(f.context.createAdapter).not.toHaveBeenCalled()
    expect(f.order).toEqual([])
    expect(await runGroupedPipeline(f.context, { ...options, check: true })).toMatchObject({ pending: 4, translated: 0 })
  })

  it.each([false, true])('retains interruption evidence only when a synchronous follow-up dispatched (%s)', async synchronous => {
    const f = await fixture()
    const abort = new AbortController()
    vi.mocked(f.adapter.translateBatch).mockImplementationOnce(async request => {
      if (synchronous) await request.beforeProviderDispatch?.()
      abort.abort()
      throw new Error('Disconnected')
    })
    const interrupted = await runGroupedPipeline(f.context, { batch: true, signal: abort.signal })
    expect(interrupted.diagnostics.some(issue => issue.code === 'PROVIDER_COST_UNKNOWN')).toBe(synchronous)
    const resumed = await runGroupedPipeline(f.context, { batch: true })
    expect(resumed.translated).toBe(synchronous ? 0 : 4)
  })

  it('prepares the first pass of all locales before translating, then removes the record after writing', async () => {
    const f = await fixture()
    const result = await runGroupedPipeline(f.context, { batch: true })
    expect(f.order).toEqual(['prepare de,fr', 'translate de', 'translate fr', 'finish de,fr'])
    const request = vi.mocked(f.batch.prepare).mock.calls[0]![0]
    expect(request).toMatchObject({ stateFile: f.stateFile, timeoutMs: 24 * 60 * 60_000 })
    expect(request.requests.every(item => item.batch === true)).toBe(true)
    expect(f.calls.every(item => item.batch === true)).toBe(true)
    expect(result).toMatchObject({ translated: 4, batch: { submitted: 2, replayable: 2 } })
    expect(JSON.parse(await readFile(join(f.cwd, 'out', 'de.json'), 'utf8'))).toEqual({ shelf: 'de Shelf', loans: 'de Loans' })
  })

  it('passes the follow-ups of every locale to the check after the results, the first locale counted once', async () => {
    const f = await fixture()
    // per locale: 2 requests, 1 in the batch at $0.50, 1 synchronous follow-up at $0.20
    const context: GroupedPipelineContext = { ...f.context, estimateOffline: async () => ({ requests: 2, inputTokens: 100, outputTokens: 10, cacheReadTokens: 5,
      costUsd: 0.7, paidEquivalentUsd: 0.7, model: 'anthropic/claude-sonnet-5-5', billing: 'paid', batch: { requests: 1, paidEquivalentUsd: 0.5 } }) }
    const deadlineAt = Date.now() + 30_000
    const result = await runGroupedPipeline(context, {
      batch: true, maxCost: 10, batchAdopt: 'msgbatch_adopted', batchTimeoutMinutes: 0.5, deadlineAt, shutdownTimeoutMs: 250,
    })
    expect(result.estimate?.total).toMatchObject({ requests: 4, cacheReadTokens: 10, batch: { requests: 2, paidEquivalentUsd: 1 } })
    const request = vi.mocked(f.batch.prepare).mock.calls[0]![0]
    expect(request).toMatchObject({ adopt: 'msgbatch_adopted', maxCostUsd: 10, timeoutMs: 30_000, deadlineAt, shutdownTimeoutMs: 250 })
    expect(request.followUpUsd).toBeCloseTo(0.4, 10)
    expect(request.batchRequestUsd).toBeCloseTo(0.5, 10)
  })

  it('passes no negative follow-ups when the batch share exceeds the paid estimate', async () => {
    const f = await fixture()
    const context: GroupedPipelineContext = { ...f.context, estimateOffline: async () => ({ requests: 1, inputTokens: 100, outputTokens: 10,
      costUsd: 0.4, paidEquivalentUsd: 0.4, model: 'anthropic/claude-sonnet-5-5', billing: 'paid', batch: { requests: 1, paidEquivalentUsd: 0.5 } }) }
    await runGroupedPipeline(context, { batch: true, maxCost: 10 })
    expect(vi.mocked(f.batch.prepare).mock.calls[0]![0].followUpUsd).toBe(0)
  })

  it('settles a locale whose flagged review was stopped after every value was written, and names the review', async () => {
    const f = await fixture()
    vi.mocked(f.adapter.translateBatch).mockImplementation(async request => {
      f.order.push(`translate ${request.targetLocale}`)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale} ${text.value}` })),
        ...(request.targetLocale === 'fr' && { aborted: { reason: 'budget' as const, message: 'budget reached', notReviewed: 2 } }) }
    })
    const result = await runGroupedPipeline(f.context, { batch: true })
    expect(result).toMatchObject({ translated: 4, pending: 0, failed: 0,
      stopped: { reason: 'budget', message: 'Translation stopped by budget in the flagged review of fr: 2 item(s) not reviewed; every value of fr was written' } })
    expect(f.order.at(-1)).toBe('finish de,fr')
  })

  it.each([undefined, 2])('keeps the record of a locale stopped by budget with values pending (not reviewed %s)', async notReviewed => {
    const f = await fixture()
    vi.mocked(f.adapter.translateBatch).mockImplementation(async request => {
      f.order.push(`translate ${request.targetLocale}`)
      const texts = request.targetLocale === 'fr' ? request.texts.slice(0, 1) : request.texts
      return { translations: texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale} ${text.value}` })),
        ...(request.targetLocale === 'fr' && { aborted: { reason: 'budget' as const, message: 'budget reached', notReviewed } }) }
    })
    const result = await runGroupedPipeline(f.context, { batch: true })
    const message = notReviewed === undefined ? 'Translation stopped by budget'
      : 'Translation stopped by budget in the flagged review of fr: 2 item(s) not reviewed; unresolved groups remain pending'
    expect(result).toMatchObject({ translated: 3, pending: 1, failed: 0, stopped: { reason: 'budget', message, pending: 1 } })
    expect(f.order.at(-1)).toBe('finish de')
  })

  it('stops a run without --batch while a batch is recorded, so nothing is paid twice', async () => {
    const f = await fixture()
    await recordBatch(f.stateFile)
    await expect(runGroupedPipeline(f.context, {})).rejects.toMatchObject({ name: 'BatchStateError', code: 'BATCH_OPEN' })
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    await expect(runGroupedPipeline(f.context, { dry: true })).resolves.toMatchObject({ pending: 4 })
  })

  it('keeps the record and translates nothing when the batch stops the run', async () => {
    const f = await fixture()
    vi.mocked(f.batch.prepare).mockResolvedValue(prepared({ stopped: { reason: 'budget', message: 'Batch cost $0.50 plus expected follow-ups $0.10 exceed budget $0.40' } }))
    const result = await runGroupedPipeline(f.context, { batch: true, maxCost: 0.4 })
    expect(result.stopped).toMatchObject({ reason: 'budget', message: expect.stringContaining('exceed budget') })
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect(f.batch.finish).not.toHaveBeenCalled()
    expect(result.translated).toBe(0)
  })

  it('resumes a recorded batch when nothing is left to translate and then removes the record', async () => {
    const f = await fixture()
    await runGroupedPipeline(f.context, { batch: true })
    await recordBatch(f.stateFile)
    vi.mocked(f.batch.prepare).mockClear()
    await runGroupedPipeline(f.context, { batch: true })
    expect(vi.mocked(f.batch.prepare).mock.calls[0]![0].requests).toEqual([])
    expect(f.batch.finish).toHaveBeenCalledTimes(2)
  })

  it('discards a recorded batch through the adapter without translating', async () => {
    const f = await fixture()
    await recordBatch(f.stateFile)
    const result = await runGroupedPipeline(f.context, {
      batchAction: 'discard', batchAdopt: 'msgbatch_adopted', batchTimeoutMinutes: 0.5, shutdownTimeoutMs: 250,
    })
    expect(f.batch.cancel).toHaveBeenCalledWith(expect.objectContaining({
      stateFile: f.stateFile, mode: 'discard', adopt: 'msgbatch_adopted', timeoutMs: 30_000, shutdownTimeoutMs: 250,
    }))
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect(result.batch?.message).toBe('Batch record discarded')
  })

  it('reports a batch cancellation with no record without constructing the adapter', async () => {
    const f = await fixture()
    const result = await runGroupedPipeline(f.context, { batchAction: 'cancel' })
    expect(result.batch).toEqual({
      ...prepared({ submitted: 0, replayable: 0, costUsd: 0 }),
      counts: { succeeded: 0, errored: 0, canceled: 0, expired: 0, dropped: 0, unused: 0 },
      message: 'No recorded batch',
    })
    expect(result.translated).toBe(0)
    expect(f.context.createAdapter).not.toHaveBeenCalled()
  })

  it('rejects dry batch cancellation and leaves the recorded state untouched', async () => {
    const f = await fixture()
    await recordBatch(f.stateFile)
    const before = await readFile(f.stateFile, 'utf8')
    await expect(runGroupedPipeline(f.context, { dry: true, batchAction: 'cancel' })).rejects.toMatchObject({
      code: 'BATCH_UNSUPPORTED', message: '--batch-cancel and --batch-discard cannot run with --dry', file: f.stateFile,
    })
    expect(f.context.createAdapter).not.toHaveBeenCalled()
    expect(await readFile(f.stateFile, 'utf8')).toBe(before)
  })

  it('does not discard the recorded state through an adapter without batch support', async () => {
    const f = await fixture()
    await recordBatch(f.stateFile)
    const before = await readFile(f.stateFile, 'utf8')
    const adapter = { ...f.adapter, batch: undefined }
    await expect(runGroupedPipeline({ ...f.context, adapter }, { batchAction: 'discard' })).rejects.toMatchObject({
      code: 'BATCH_UNSUPPORTED', message: 'Message Batches need ai.provider anthropic', file: f.stateFile,
    })
    expect(adapter.translateBatch).not.toHaveBeenCalled()
    expect(await readFile(f.stateFile, 'utf8')).toBe(before)
  })

  it.each(['abort', 'continue'] as const)('does not settle a locale whose translation threw (failureMode %s)', async failureMode => {
    const f = await fixture({ translation: { failureMode } })
    vi.mocked(f.adapter.translateBatch).mockImplementation(async request => {
      f.order.push(`translate ${request.targetLocale}`)
      if (request.targetLocale === 'de') throw new Error('provider 529')
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale} ${text.value}` })) }
    })
    await runGroupedPipeline(f.context, { batch: true })
    expect(f.order.at(-1)).toBe(failureMode === 'abort' ? 'finish ' : 'finish fr')
    expect(f.order).not.toContain('finish de,fr')
  })

  it('admits the follow-ups against the cap minus the batch already paid for all locales', async () => {
    const f = await fixture()
    const usage = { requests: 4, inputTokens: 4000, outputTokens: 400, costUsd: 0, paidEquivalentUsd: 0.3, model: 'test-model', billing: 'paid' as const }
    vi.mocked(f.batch.prepare).mockResolvedValue({ ...prepared({ costUsd: 0.3 }), usage, usageByLocale: { de: usage } })
    const budgets: Array<{ maxCostUsd: number; spentUsd: number } | undefined> = []
    vi.mocked(f.adapter.translateBatch).mockImplementation(async request => {
      budgets.push(request.budget)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale} ${text.value}` })),
        usage: { requests: 1, inputTokens: 10, outputTokens: 10, costUsd: 0, paidEquivalentUsd: 0.05, model: 'test-model', billing: 'paid' } }
    })
    const result = await runGroupedPipeline(f.context, { batch: true, maxCost: 0.4 })
    expect(budgets).toEqual([{ maxCostUsd: 0.4, spentUsd: 0.3 }, { maxCostUsd: 0.4, spentUsd: expect.closeTo(0.35, 10) }])
    expect(result.usage?.total.paidEquivalentUsd).toBeCloseTo(0.4, 10)
    expect(result.usage?.perLocale.de?.paidEquivalentUsd).toBeCloseTo(0.35, 10)
    expect(result.usage?.perLocale.fr?.paidEquivalentUsd).toBeCloseTo(0.05, 10)
  })
})
