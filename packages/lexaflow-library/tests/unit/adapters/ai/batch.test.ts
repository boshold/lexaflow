import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { estimateAiRequest } from '../../../../src/adapters/ai/estimate.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import { priceLookup } from '../../../../src/adapters/ai/usage.js'
import { readBatchState } from '../../../../src/core/batch-state.js'
import type { RateLimitClock } from '../../../../src/adapters/ai/rate-limit.js'
import type { BatchPrepareRequest, TranslateBatchRequest } from '../../../../src/types/adapter.js'
import { answer, FakeBatches } from './batch-fake.js'
import { translationConfig } from '../../../support/config.js'

const info = vi.hoisted(() => vi.fn())
vi.mock('../../../../src/utils/logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), info, warn: vi.fn(), error: vi.fn() }) }))

const config = (overrides: Record<string, unknown> = {}) => AiConfigSchema.parse({
  provider: 'anthropic', apiKey: 'not-a-real-key', tier: 'paid', model: 'claude-sonnet-5-5', review: false, batchSize: 2, ...overrides,
})

function request(locale: string, count = 4): TranslateBatchRequest {
  return {
    sourceLocale: 'en', targetLocale: locale, batch: true,
    texts: Array.from({ length: count }, (_, index) => ({ id: `app::book${index}`, key: `book${index}`, value: `Return book ${index}`, context: `Library shelf ${index}` })),
  }
}

function fakeClock(): RateLimitClock & { slept: number[] } {
  let now = Date.parse('2026-11-19T10:00:00.000Z')
  const slept: number[] = []
  return { slept, now: () => now, sleep: async (ms) => { slept.push(ms); now += ms } }
}

/** Synchronous model: counts calls and answers like the batch */
function syncModel() {
  const calls: string[] = []
  const model = new MockLanguageModelV4({
    provider: 'anthropic.messages',
    modelId: 'claude-sonnet-5-5',
    doGenerate: async (options) => {
      const prompt = options.prompt.filter(message => message.role === 'user').flatMap(message => message.content)
        .flatMap(part => part.type === 'text' ? [part.text] : []).join('')
      calls.push(prompt)
      const ids = z.object({ items: z.array(z.object({ id: z.string() })) }).parse(JSON.parse(prompt)).items.map(item => item.id)
      return {
        content: [{ type: 'text', text: JSON.stringify({ items: ids.map(id => ({ id, text: `Synchrone ${id}` })) }) }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 100, text: 100, reasoning: 0 } },
        response: { modelId: 'claude-sonnet-5-5' },
        warnings: [],
      }
    },
  })
  return { model, calls }
}

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'lexaflow-batch-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

function setup(overrides: Record<string, unknown> = {}, client = new FakeBatches(), concurrency = 2) {
  const clock = fakeClock()
  const sync = syncModel()
  const adapter = new AiAdapter(config(overrides), translationConfig({ concurrency, retries: 1, failureMode: 'continue' }), { model: sync.model, batchClient: client, clock })
  const stateFile = join(dir, '.lexaflow-batch.json')
  const prepare = (requests: TranslateBatchRequest[], extra: Partial<BatchPrepareRequest> = {}) =>
    adapter.batch!.prepare({ requests, stateFile, timeoutMs: 24 * 60 * 60_000, signal: new AbortController().signal, ...extra })
  return { adapter, client, clock, sync, stateFile, prepare }
}

describe('AiAdapter Message Batches', () => {
  it('submits the first pass of all locales once and answers the requests from the results at batch prices', async () => {
    const { adapter, client, sync, stateFile, prepare, clock } = setup()
    const prepared = await prepare([request('fr'), request('de')])
    expect(client.calls.filter(call => call === 'create')).toHaveLength(1)
    const submitted = [...client.batches.values()][0]!.requests
    expect(submitted.map(item => item.custom_id)).toEqual([expect.stringMatching(/^lf-fr-1-/), expect.stringMatching(/^lf-fr-2-/), expect.stringMatching(/^lf-de-1-/), expect.stringMatching(/^lf-de-2-/)])
    expect(JSON.stringify(submitted)).not.toContain('cache_control')
    expect(submitted[0]!.params).toMatchObject({ model: 'claude-sonnet-5-5', max_tokens: expect.any(Number) })
    expect(submitted[0]!.params).not.toHaveProperty('stream')
    expect(prepared).toMatchObject({ submitted: 4, replayable: 4, counts: { succeeded: 4, errored: 0 } })
    expect(clock.slept).toEqual([30_000])
    const state = await readBatchState(stateFile)
    expect(state?.batches[0]).toMatchObject({ id: 'msgbatch_1', status: 'ended' })
    expect(JSON.stringify(state)).not.toContain('Return book')
    expect(JSON.stringify(state)).not.toContain('not-a-real-key')

    const list = priceLookup({ inputTokens: 1000, outputTokens: 100 }, 'claude-sonnet-5-5', 'anthropic')!
    // Counted once for the batch; the replayed requests add nothing
    expect(prepared.usage).toMatchObject({ requests: 4 })
    expect(prepared.usage?.paidEquivalentUsd).toBeCloseTo(list * 0.5 * 4, 10)
    const fr = await adapter.translateBatch(request('fr'))
    const de = await adapter.translateBatch(request('de'))
    expect(sync.calls).toHaveLength(0)
    expect(fr.translations.map(item => item.translatedValue)).toEqual(['Rendre le livre 1', 'Rendre le livre 2', 'Rendre le livre 1', 'Rendre le livre 2'])
    expect(de.translations).toHaveLength(4)
    expect(fr.usage).toMatchObject({ requests: 0, paidEquivalentUsd: 0 })
  })

  it('sends errored and expired requests and follow-ups through the synchronous path', async () => {
    const { adapter, client, sync, prepare } = setup()
    client.outcome = (item, index) => index === 0 ? { type: 'errored', error: { type: 'overloaded_error' } }
      : index === 1 ? { type: 'expired' }
      : index === 2 ? { type: 'succeeded', message: answer(item.params, undefined, id => id !== '2') }
      : { type: 'succeeded', message: answer(item.params) }
    const prepared = await prepare([request('fr', 8)])
    expect(prepared).toMatchObject({ replayable: 2, counts: { succeeded: 2, errored: 1, expired: 1 } })
    const result = await adapter.translateBatch(request('fr', 8))
    // the errored and the expired batch, then the item missing from the third answer as a collected retry
    expect(sync.calls).toHaveLength(3)
    expect(sync.calls[2]).toContain('id missing from model output')
    expect(result.errors).toBeUndefined()
    expect(result.translations.map(item => item.translatedValue)).toEqual(['Synchrone 1', 'Synchrone 2', 'Synchrone 1', 'Synchrone 2', 'Rendre le livre 1', 'Rendre le livre 1', 'Rendre le livre 2', 'Synchrone 2'])
  })

  it('estimates the first pass at batch prices without a cache marker and the retries synchronously', async () => {
    const options = { config: config({ batchSize: 40 }), model: 'claude-sonnet-5-5', countTokens: (text: string) => Math.ceil(text.length / 4) }
    const texts = Array.from({ length: 400 }, (_, index) => ({ id: `app::book${index}`, key: `book${index}`, value: `Return book ${index} to the shelf` }))
    const sync = await estimateAiRequest({ sourceLocale: 'en', targetLocale: 'fr', texts }, options)
    const batched = await estimateAiRequest({ sourceLocale: 'en', targetLocale: 'fr', texts, batch: true }, options)
    expect(batched.requests).toBe(sync.requests)
    expect(batched.batch).toEqual({ requests: 10, paidEquivalentUsd: expect.any(Number) })
    expect(batched.cacheReadTokens ?? 0).toBe(0)
    expect(batched.paidEquivalentUsd!).toBeLessThan(sync.paidEquivalentUsd!)
    expect(batched.paidEquivalentUsd! - batched.batch!.paidEquivalentUsd!).toBeGreaterThan(0)
    expect(sync.batch).toBeUndefined()
  })

  it('removes the record only when every locale with planned results was written', async () => {
    const { adapter, stateFile, prepare } = setup()
    await prepare([request('fr'), request('de')])
    expect(await readFile(stateFile, 'utf8')).toContain('msgbatch_1')
    expect(await adapter.batch!.finish(stateFile, new Set(['fr']))).toBe(false)
    expect(await readBatchState(stateFile)).toBeDefined()
    expect(await adapter.batch!.finish(stateFile, new Set(['fr', 'de']))).toBe(true)
    expect(await readBatchState(stateFile)).toBeUndefined()
  })

  it('settles results whose request is no longer planned', async () => {
    const { stateFile, prepare, client } = setup()
    await prepare([request('fr'), request('de')])
    // A later run plans only fr: the de results are no longer used
    const again = new AiAdapter(config(), translationConfig({ concurrency: 2, retries: 1, failureMode: 'continue' }), { model: syncModel().model, batchClient: client, clock: fakeClock() })
    await again.batch!.prepare({ requests: [request('fr')], stateFile, timeoutMs: 24 * 60 * 60_000, signal: new AbortController().signal })
    expect(await again.batch!.finish(stateFile, new Set(['fr']))).toBe(true)
  })

  it('still applies the paid results of later batches after a budget stop in the same locale', async () => {
    const client = new FakeBatches()
    // the first batch answers invalid JSON: its retry is synchronous and over budget
    client.outcome = (item, index) => ({ type: 'succeeded', message: index === 0
      ? { ...answer(item.params), content: [{ type: 'text', text: 'not json' }] } : answer(item.params) })
    const { adapter, sync, prepare } = setup({}, client, 1)
    await prepare([request('fr')])
    const result = await adapter.translateBatch({ ...request('fr'), budget: { maxCostUsd: 1e-9, spentUsd: 0 } })
    expect(sync.calls).toHaveLength(0)
    expect(result.aborted).toMatchObject({ reason: 'budget' })
    expect(result.translations.map(item => item.id)).toEqual(['app::book2', 'app::book3'])
  })

  it('keeps the record after a budget stop and says the applied results only wait for their follow-ups', async () => {
    const client = new FakeBatches()
    client.outcome = (item, index) => ({ type: 'succeeded', message: index === 0
      ? { ...answer(item.params), content: [{ type: 'text', text: 'not json' }] } : answer(item.params) })
    const { adapter, stateFile, prepare } = setup({}, client, 1)
    await prepare([request('fr'), request('de')])
    await adapter.translateBatch({ ...request('fr'), budget: { maxCostUsd: 1e-9, spentUsd: 0 } })
    info.mockClear()
    expect(await adapter.batch!.finish(stateFile, new Set())).toBe(false)
    expect(info.mock.calls.map(call => call[0])).toEqual([
      'Batch record kept: results of 3 request(s) were paid but not written yet; rerun with --batch to apply them (nothing is submitted again)',
      'Batch record kept: results of 1 request(s) were applied, but follow-ups in fr are still open; rerun with --batch to finish them (nothing is submitted again)',
    ])
  })

  it('does not count an incomplete batch result as applied', async () => {
    const client = new FakeBatches()
    client.outcome = (item, index) => ({ type: 'succeeded', message: index === 0 ? { ...answer(item.params), stop_reason: 'max_tokens' } : answer(item.params) })
    const { adapter, stateFile, prepare } = setup({}, client, 1)
    await prepare([request('fr')])
    await adapter.translateBatch({ ...request('fr'), budget: { maxCostUsd: 1e-9, spentUsd: 0 } })
    info.mockClear()
    expect(await adapter.batch!.finish(stateFile, new Set())).toBe(false)
    expect(info.mock.calls.map(call => call[0])).toEqual([
      'Batch record kept: results of 1 request(s) were paid but not written yet; rerun with --batch to apply them (nothing is submitted again)',
      'Batch record kept: results of 1 request(s) were applied, but follow-ups in fr are still open; rerun with --batch to finish them (nothing is submitted again)',
    ])
  })

  it('rebuilds the recorded requests whose items are still pending after a partial commit', async () => {
    const client = new FakeBatches()
    const first = setup({}, client)
    await first.prepare([request('fr')])
    // book0 was written before the stop; book1 to book3 are pending and regroup
    const pending: TranslateBatchRequest = { ...request('fr'), texts: request('fr').texts.slice(1) }
    const rerun = setup({}, client)
    const prepared = await rerun.prepare([pending], { maxCostUsd: 100, followUpUsd: 0, batchRequestUsd: 0.01 })
    expect(prepared).toMatchObject({ submitted: 0, resumed: 2, replayable: 1 })
    expect(client.calls.filter(call => call === 'create')).toHaveLength(1)
    const result = await rerun.adapter.translateBatch(pending)
    expect(rerun.sync.calls).toHaveLength(1)
    expect(rerun.sync.calls[0]).toContain('Return book 1')
    expect(rerun.sync.calls[0]).not.toContain('Return book 2')
    expect(result.translations.map(item => item.id).sort()).toEqual(['app::book1', 'app::book2', 'app::book3'])
    expect(await rerun.adapter.batch!.finish(rerun.stateFile, new Set(['fr']))).toBe(true)
  })

  it('attributes the billed batch usage to the recorded locale and counts it only once across runs', async () => {
    const client = new FakeBatches()
    const first = setup({}, client)
    const prepared = await first.prepare([request('fr'), request('de', 2)])
    expect(prepared.usageByLocale?.fr?.requests).toBe(2)
    expect(prepared.usageByLocale?.de?.requests).toBe(1)
    const again = await setup({}, client).prepare([request('fr'), request('de', 2)])
    expect(again.usage).toBeUndefined()
    expect(again.earlierCostUsd).toBeCloseTo(prepared.costUsd!, 10)
  })
})
