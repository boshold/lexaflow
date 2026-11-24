import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runGroupedPipeline, type GroupedPipelineContext } from '../../src/core/grouped-pipeline.js'
import { withUsage } from '../../src/core/usage.js'
import { RunStoppedError } from '../../src/core/errors.js'
import type { AdapterEstimate, TranslationAdapter, TranslateBatchRequest } from '../../src/types/adapter.js'

const logs = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock('../../src/utils/logger.js', () => ({ createLogger: () => ({ warn: logs.warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() }) }))
const directories: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  logs.warn.mockClear()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

const estimate = (patch: Partial<AdapterEstimate> = {}): AdapterEstimate => ({
  requests: 1, inputTokens: 10, outputTokens: 3, costUsd: 0.7, paidEquivalentUsd: 0.7, model: 'google/test-model', ...patch,
})
async function fixture(source: unknown = { hello: 'Hello' }, patch: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(resolve('.grouped-budget-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify(source))
  const config = { sourceLocale: 'en', targetLocales: ['de', 'fr'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'custom-test', ...patch }
  const calls: TranslateBatchRequest[] = []
  const adapter: TranslationAdapter = {
    name: 'custom-test', validateConfig: vi.fn(), checkStatus: vi.fn(async () => ({ available: true })),
    translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async request => {
      calls.push(request)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }
    }),
  }
  const createAdapter = vi.fn(() => adapter)
  const estimateOffline = vi.fn(async (_request: TranslateBatchRequest) => estimate())
  const context: GroupedPipelineContext = { cwd, config, sources: [{ file: 'source.json', namespace: '' }], createAdapter, estimateOffline }
  return { cwd, config, adapter, calls, createAdapter, estimateOffline, context }
}
async function filesBelow(directory: string, prefix = ''): Promise<string[]> {
  const files: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = join(prefix, entry.name)
    if (entry.isDirectory()) files.push(...await filesBelow(join(directory, entry.name), name))
    else files.push(name)
  }
  return files.sort()
}

describe('grouped pipeline budget and retained engine contracts', () => {
  it('accepts nullable custom estimates and propagates unknown token totals offline', async () => {
    const f = await fixture()
    f.estimateOffline.mockResolvedValue(estimate({ inputTokens: null, outputTokens: null }))
    const result = await runGroupedPipeline(f.context, { dry: true })
    expect(result.estimate?.total).toMatchObject({ requests: 2, inputTokens: null, outputTokens: null })
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it.each([
    { billing: 'paid', maxCost: 3 },
    { billing: 'subscription', maxCost: 3 },
    { billing: 'subscription', maxCost: undefined },
  ] as const)('handles unknown prior $billing spend with maxCost=$maxCost', async ({ billing, maxCost }) => {
    const f = await fixture(undefined, { translation: { failureMode: 'continue' } })
    f.adapter.translateBatch = vi.fn<TranslationAdapter['translateBatch']>(async request => {
      if (request.targetLocale === 'de') throw withUsage(new Error('Failed after dispatch'), {
        requests: 1, inputTokens: null, outputTokens: 2, costUsd: billing === 'subscription' ? 0 : null, paidEquivalentUsd: null, model: 'test-model', billing,
      })
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Bonjour' })), usage: { requests: 1, inputTokens: 5, outputTokens: 2, costUsd: billing === 'subscription' ? 0 : 0.1, paidEquivalentUsd: 0.1, model: 'test-model', billing } }
    })
    const result = await runGroupedPipeline(f.context, { maxCost })
    expect(result.usage?.perLocale.de).toMatchObject({ requests: 1, inputTokens: null, outputTokens: 2 })
    expect(result.usage?.total).toMatchObject({ requests: billing === 'paid' ? 1 : 2, inputTokens: null, paidEquivalentUsd: null })
    expect(f.adapter.translateBatch).toHaveBeenCalledTimes(billing === 'paid' ? 1 : 2)
    const unknownSpend = 'Cannot enforce maxCost: previous usage is unknown'
    if (billing === 'paid') expect(result.stopped).toMatchObject({ reason: 'budget', message: unknownSpend })
    else expect(result.stopped).toBeUndefined()
    const warn = billing === 'subscription' && maxCost !== undefined
    expect(logs.warn.mock.calls).toEqual(warn ? [[`${unknownSpend}; continuing (subscription run)`]] : [])
    if (warn) expect(f.adapter.translateBatch).toHaveBeenCalledWith(expect.objectContaining({ targetLocale: 'fr', budget: { maxCostUsd: maxCost, spentUsd: 0 } }))
  })

  it.each([
    { dry: false, priced: true }, { dry: true, priced: true }, { dry: false, priced: false }, { dry: true, priced: false },
  ])('the grouped pipeline refuses an already supplied adapter estimate before requests: %j', async ({ dry, priced }) => {
    const f = await fixture(undefined, { targetLocales: ['de'] })
    const suppliedEstimate = vi.fn(async function (this: TranslationAdapter, request: TranslateBatchRequest) {
      expect(this).toBe(f.adapter)
      expect(request.targetLocale).toBe('de')
      return estimate({ costUsd: priced ? 5 : null, paidEquivalentUsd: priced ? 5 : null })
    })
    f.adapter.estimate = suppliedEstimate
    const result = await runGroupedPipeline({ ...f.context, adapter: f.adapter, estimateOffline: undefined }, { dry, maxCost: 1 })
    expect(result).toMatchObject({ translated: 0, pending: 1, failed: 0, sourceFilesWritten: 0, stopped: { reason: 'budget' } })
    expect(result.estimate?.total.paidEquivalentUsd).toBe(priced ? 5 : null)
    expect(suppliedEstimate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetLocale: 'de', texts: [expect.objectContaining({ key: 'hello' })] }))
    expect(f.estimateOffline).not.toHaveBeenCalled()
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(f.adapter.checkStatus).not.toHaveBeenCalled()
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect(await filesBelow(f.cwd)).toEqual(['source.json'])
    if (dry) expect(await readdir(f.cwd)).toEqual(['source.json'])
  })

  it.each([false, true])('the grouped pipeline estimates an admitted supplied adapter without a factory (dry=%s)', async dry => {
    const f = await fixture(undefined, { targetLocales: ['de'] })
    f.adapter.estimate = vi.fn(async function (this: TranslationAdapter) {
      expect(this).toBe(f.adapter)
      return estimate({ costUsd: 0.25, paidEquivalentUsd: 0.25 })
    })
    const result = await runGroupedPipeline({ ...f.context, adapter: f.adapter, estimateOffline: undefined }, { dry, maxCost: 1 })
    expect(result.stopped).toBeUndefined()
    expect(result.estimate?.total.paidEquivalentUsd).toBe(0.25)
    expect(result.translated).toBe(dry ? 0 : 1)
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(f.adapter.translateBatch).toHaveBeenCalledTimes(dry ? 0 : 1)
    if (dry) expect(await readdir(f.cwd)).toEqual(['source.json'])
  })

  it('passes adapter diagnostics into the run result', async () => {
    const f = await fixture(undefined, { targetLocales: ['de'] })
    const note = { code: 'ADMISSION_SOFT_BUDGET_EXHAUSTED', severity: 'info' as const, locale: 'de', message: 'soft retry budget used up: 3 answer(s) accepted with soft findings; qa reports them' }
    f.adapter.translateBatch = vi.fn<TranslationAdapter['translateBatch']>(async request => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })), diagnostics: [note],
    }))
    const result = await runGroupedPipeline(f.context, {})
    expect(result.diagnostics).toContainEqual(note)
  })

  it('gates maxCost on the high end of the estimate range, else on the list price', async () => {
    const range = { low: 0.3, mid: 0.4, high: 0.6, calibrated: false }
    const ranged = await fixture()
    ranged.estimateOffline.mockResolvedValue(estimate({ costUsd: 0.4, paidEquivalentUsd: 0.4, range }))
    const stopped = await runGroupedPipeline(ranged.context, { dry: true, maxCost: 1 })
    expect(stopped.stopped).toMatchObject({ reason: 'budget', message: 'Estimate up to $1.20 exceeds budget $1.00; nothing sent' })
    expect(stopped.estimate?.perLocale.de?.range).toEqual(range)

    const plain = await fixture()
    plain.estimateOffline.mockResolvedValue(estimate({ costUsd: 0.4, paidEquivalentUsd: 0.4 }))
    expect((await runGroupedPipeline(plain.context, { dry: true, maxCost: 1 })).stopped).toBeUndefined()
  })

  it('admits an estimate exactly at the configured cost cap', async () => {
    const f = await fixture(undefined, { targetLocales: ['de'] })
    f.estimateOffline.mockResolvedValue(estimate({
      range: { low: 0.5, mid: 0.7, high: 1, calibrated: false },
    }))
    const result = await runGroupedPipeline(f.context, { maxCost: 1 })
    expect(result.stopped).toBeUndefined()
    expect(result.translated).toBe(1)
    expect(f.calls[0]?.budget).toEqual({ maxCostUsd: 1, spentUsd: 0 })
  })

  it('warns for an unpriced subscription estimate alongside a priced API locale', async () => {
    const f = await fixture()
    f.estimateOffline.mockImplementation(async request => request.targetLocale === 'de'
      ? estimate({ billing: 'paid' })
      : estimate({ billing: 'subscription', costUsd: 0, paidEquivalentUsd: null }))
    const result = await runGroupedPipeline(f.context, { dry: true, maxCost: 1 })
    expect(result.stopped).toBeUndefined()
    expect(result.estimate?.total.paidEquivalentUsd).toBeNull()
    expect(logs.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('continuing (subscription run)'))
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('the grouped pipeline keeps unpriced supplied subscription estimates advisory during dry runs', async () => {
    const f = await fixture(undefined, { targetLocales: ['de'] })
    f.adapter.estimate = vi.fn(async () => estimate({ costUsd: 0, paidEquivalentUsd: null, billing: 'subscription' }))
    const result = await runGroupedPipeline({ ...f.context, adapter: f.adapter, estimateOffline: undefined }, { dry: true, maxCost: 1 })
    expect(result.stopped).toBeUndefined()
    expect(result.estimate?.total).toMatchObject({ costUsd: 0, paidEquivalentUsd: null, billing: 'subscription' })
    expect(logs.warn).toHaveBeenCalledOnce()
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect(await readdir(f.cwd)).toEqual(['source.json'])
  })

  it('the grouped pipeline check never invokes an already supplied adapter estimator', async () => {
    const f = await fixture(undefined, { targetLocales: ['de'] })
    f.adapter.estimate = vi.fn(async () => { throw new Error('Must not estimate') })
    expect(await runGroupedPipeline({ ...f.context, adapter: f.adapter, estimateOffline: undefined }, { check: true, maxCost: 1 })).toMatchObject({ translated: 0, pending: 1 })
    expect(f.adapter.estimate).not.toHaveBeenCalled()
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await readdir(f.cwd)).toEqual(['source.json'])
  })

  it('prefers the explicit offline estimator over the supplied adapter estimator', async () => {
    const f = await fixture(undefined, { targetLocales: ['de'] })
    f.adapter.estimate = vi.fn(async () => { throw new Error('Must not use fallback') })
    await runGroupedPipeline({ ...f.context, adapter: f.adapter }, { dry: true })
    expect(f.estimateOffline).toHaveBeenCalledOnce()
    expect(f.adapter.estimate).not.toHaveBeenCalled()
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it.each([false, true])('refuses the whole multi-locale estimate above maxCost before provider work (dry=%s)', async dry => {
    const f = await fixture()
    const before = await readdir(f.cwd)
    const result = await runGroupedPipeline(f.context, { dry, maxCost: 1 })
    expect(f.estimateOffline.mock.calls.map(([request]) => request.targetLocale)).toEqual(['de', 'fr'])
    expect(result).toMatchObject({ translated: 0, pending: 2, failed: 0, toTranslate: 2, sourceFilesWritten: 0,
      estimate: { perLocale: { de: { paidEquivalentUsd: 0.7 }, fr: { paidEquivalentUsd: 0.7 } }, total: { paidEquivalentUsd: 1.4 } },
      stopped: { reason: 'budget', pending: 2, message: 'Estimate $1.40 exceeds budget $1.00; nothing sent' } })
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(f.adapter.checkStatus).not.toHaveBeenCalled()
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect(await filesBelow(f.cwd)).toEqual(['source.json'])
    if (dry) expect(await readdir(f.cwd)).toEqual(before)
  })

  it.each([false, true])('refuses an unpriced API estimate without provider requests (dry=%s)', async dry => {
    const f = await fixture()
    f.estimateOffline.mockResolvedValue(estimate({ costUsd: null, paidEquivalentUsd: null }))
    const result = await runGroupedPipeline(f.context, { dry, maxCost: 1 })
    expect(result.stopped).toEqual({ reason: 'budget', pending: 2, message: 'Cannot enforce maxCost: no price data for google/test-model' })
    expect(result.estimate?.total.paidEquivalentUsd).toBeNull()
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(logs.warn).not.toHaveBeenCalled()
    expect(await filesBelow(f.cwd)).toEqual(['source.json'])
    if (dry) expect(await readdir(f.cwd)).toEqual(['source.json'])
  })

  it.each([false, true])('warns once and continues for unpriced subscription estimates (dry=%s)', async dry => {
    const f = await fixture({ hello: 'Hello', second: 'Second' })
    f.estimateOffline.mockResolvedValue(estimate({ costUsd: 0, paidEquivalentUsd: null, billing: 'subscription', model: 'claude-code/claude-future' }))
    const result = await runGroupedPipeline(f.context, { dry, maxCost: 1 })
    expect(result.stopped).toBeUndefined()
    expect(logs.warn.mock.calls).toEqual([['Cannot enforce maxCost: no price data for claude-code/claude-future; continuing (subscription run)']])
    expect(result.estimate?.total).toMatchObject({ costUsd: 0, paidEquivalentUsd: null, billing: 'subscription' })
    if (dry) {
      expect(f.createAdapter).not.toHaveBeenCalled()
      expect(await readdir(f.cwd)).toEqual(['source.json'])
    } else {
      expect(f.createAdapter).toHaveBeenCalledOnce()
      expect(f.adapter.translateBatch).toHaveBeenCalledTimes(2)
      expect(result).toMatchObject({ translated: 4, failed: 0, pending: 0 })
    }
  })

  it('enforces known subscription list prices even when incremental API cost is zero', async () => {
    const f = await fixture()
    f.estimateOffline.mockResolvedValue(estimate({ costUsd: 0, billing: 'subscription' }))
    expect((await runGroupedPipeline(f.context, { maxCost: 1 })).stopped?.reason).toBe('budget')
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('does not treat an unpriced API locale as an unpriced subscription', async () => {
    const f = await fixture()
    f.estimateOffline.mockImplementation(async request => estimate({ paidEquivalentUsd: null,
      billing: request.targetLocale === 'de' ? 'paid' : 'subscription', costUsd: request.targetLocale === 'de' ? null : 0 }))
    expect((await runGroupedPipeline(f.context, { maxCost: 1 })).stopped?.reason).toBe('budget')
    expect(logs.warn).not.toHaveBeenCalled()
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('check ignores estimates and budget without guards, output or provider construction', async () => {
    const f = await fixture()
    f.estimateOffline.mockImplementation(async () => { throw new Error('Must not estimate') })
    const result = await runGroupedPipeline(f.context, { check: true, maxCost: 0.01 })
    expect(result).toMatchObject({ translated: 0, pending: 2, toTranslate: 2 })
    expect(result.estimate).toBeUndefined()
    expect(result.stopped).toBeUndefined()
    expect(f.estimateOffline).not.toHaveBeenCalled()
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await readdir(f.cwd)).toEqual(['source.json'])
  })

  it('uses configured maxCost and lets the explicit option override it', async () => {
    const f = await fixture(undefined, { translation: { maxCost: 1 } })
    expect((await runGroupedPipeline(f.context)).stopped?.reason).toBe('budget')
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await runGroupedPipeline(f.context, { maxCost: 2 })).toMatchObject({ translated: 2, pending: 0, failed: 0 })
    expect(f.calls.map(call => call.budget?.maxCostUsd)).toEqual([2, 2])
  })

  it('passes the overridden budget with cumulative list-price spend rather than API spend', async () => {
    const f = await fixture(undefined, { translation: { maxCost: 9 } })
    f.estimateOffline.mockResolvedValue(estimate({ costUsd: 0.1, paidEquivalentUsd: 0.25 }))
    f.adapter.translateBatch = vi.fn<TranslationAdapter['translateBatch']>(async request => {
      f.calls.push(request)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })),
        usage: { requests: 1, inputTokens: 1, outputTokens: 1, costUsd: 0.1, paidEquivalentUsd: 0.25, model: 'test-model' } }
    })
    await runGroupedPipeline(f.context, { maxCost: 2 })
    expect(f.calls.map(call => call.budget)).toEqual([{ maxCostUsd: 2, spentUsd: 0 }, { maxCostUsd: 2, spentUsd: 0.25 }])
  })

  it('estimates only eligible selected nonraw work and retains handwritten skipReview', async () => {
    const f = await fixture({ hello: 'Hello', raw: { $raw: true, $value: 'Brand' }, blank: ' ' }, { handWrittenLocales: ['de'] })
    expect(await runGroupedPipeline(f.context, { dry: true, locales: ['de'], maxCost: 1 })).toMatchObject({ pending: 3 })
    expect(f.estimateOffline).toHaveBeenCalledOnce()
    expect(f.estimateOffline).toHaveBeenCalledWith(expect.objectContaining({ targetLocale: 'de', skipReview: true,
      texts: [expect.objectContaining({ key: 'hello' })] }), expect.objectContaining({ handWrittenLocales: ['de'] }))
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await readdir(f.cwd)).toEqual(['source.json'])
  })

  it('does not estimate raw-only work even with a budget', async () => {
    const f = await fixture({ raw: { $raw: true, $value: 'Brand' } })
    expect(await runGroupedPipeline(f.context, { maxCost: 0.01 })).toMatchObject({ translated: 2, failed: 0 })
    expect(f.estimateOffline).not.toHaveBeenCalled()
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('does not expose SDK errors when an offline estimator fails', async () => {
    const f = await fixture()
    f.estimateOffline.mockRejectedValue(new Error('SECRET_SENTINEL_sdk_body'))
    await expect(runGroupedPipeline(f.context, { maxCost: 1 })).rejects.toThrow('Offline translation estimate failed')
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await filesBelow(f.cwd)).toEqual(['source.json'])
  })

  it('forwards authored context, example, note, length and plural/gender metadata to the adapter', async () => {
    const f = await fixture({ greeting: { '$female.$one': 'Hello', $context: 'Greeting label', $example: 'Hello Jane', $note: 'Short greeting', $maxLength: 24 } }, { targetLocales: ['de'] })
    await runGroupedPipeline(f.context)
    expect(f.calls[0]?.texts).toEqual([expect.objectContaining({ key: 'greeting', value: 'Hello', context: 'Greeting label', example: 'Hello Jane',
      note: 'Short greeting', maxLength: 24, pluralForm: 'one', contextVariant: 'female' })])
  })

  it('retains per-locale usage and nullable monetary totals end to end', async () => {
    const f = await fixture()
    f.adapter.translateBatch = vi.fn<TranslationAdapter['translateBatch']>(async request => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })),
      usage: { requests: 2, inputTokens: 10, outputTokens: 4, ...(request.targetLocale === 'de' ? { cacheReadTokens: 3 } : {}),
        costUsd: request.targetLocale === 'de' ? 0.1 : null, paidEquivalentUsd: request.targetLocale === 'de' ? 0.2 : null, model: 'test-model' },
    }))
    const result = await runGroupedPipeline(f.context)
    expect(result.usage?.perLocale.de).toMatchObject({ requests: 2, inputTokens: 10, cacheReadTokens: 3, costUsd: 0.1, paidEquivalentUsd: 0.2 })
    expect(result.usage?.perLocale.fr).toMatchObject({ requests: 2, inputTokens: 10, costUsd: null, paidEquivalentUsd: null })
    expect(result.usage?.total).toEqual({ requests: 4, inputTokens: 20, outputTokens: 8, cacheReadTokens: null, costUsd: null, paidEquivalentUsd: null, model: 'test-model' })
  })

  it('throws RunStoppedError with a safe complete partial result for CI adapter stops', async () => {
    const f = await fixture({ a: 'Alpha', b: 'Beta' }, { targetLocales: ['de'] })
    f.adapter.translateBatch = vi.fn<TranslationAdapter['translateBatch']>(async () => ({ translations: [], aborted: { reason: 'budget', message: 'SECRET_SENTINEL_sdk_body' } }))
    const error: unknown = await runGroupedPipeline(f.context, { ci: true }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(RunStoppedError)
    if (!(error instanceof RunStoppedError)) throw new Error('Expected CI partial result')
    expect(error.result).toMatchObject({ translated: 0, pending: 2, failed: 0, toTranslate: 2, stopped: { reason: 'budget', pending: 2 } })
    expect(error.message).toBe('CI mode: run stopped (budget): Translation stopped by budget; 0 translated, 2 pending')
    expect(error.message).not.toContain('SECRET_SENTINEL')
  })

  it('throws RunStoppedError for CI preflight budget refusal without constructing a provider', async () => {
    const f = await fixture()
    const error: unknown = await runGroupedPipeline(f.context, { ci: true, maxCost: 1 }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(RunStoppedError)
    if (!(error instanceof RunStoppedError)) throw new Error('Expected CI partial result')
    expect(error.result).toMatchObject({ translated: 0, pending: 2, stopped: { reason: 'budget' }, estimate: { total: { paidEquivalentUsd: 1.4 } } })
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('preserves the ordinary live CI failure message after translations commit', async () => {
    const f = await fixture(undefined, { targetLocales: ['de'] })
    const error: unknown = await runGroupedPipeline(f.context, { ci: true }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(RunStoppedError)
    if (!(error instanceof RunStoppedError)) throw new Error('Expected CI partial result')
    expect(error.message).toBe('CI mode: 1 translations needed, 0 failed')
    expect(error.result).toMatchObject({ translated: 1, pending: 0, failed: 0, sourceFilesWritten: 1, toTranslate: 0 })
    expect(await readFile(join(f.cwd, 'out/de.json'), 'utf8')).toContain('DE Hello')
    expect((await readdir(f.cwd)).some(name => name.includes('.lexaflow-write'))).toBe(false)
  })

  it('keeps fully current CI runs successful without new requests', async () => {
    const f = await fixture(undefined, { targetLocales: ['de'] })
    await runGroupedPipeline(f.context)
    f.createAdapter.mockClear()
    expect(await runGroupedPipeline(f.context, { ci: true })).toMatchObject({ translated: 0, failed: 0, pending: 0 })
    expect(f.createAdapter).not.toHaveBeenCalled()
  })
})
