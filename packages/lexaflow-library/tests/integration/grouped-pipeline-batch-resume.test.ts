import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import type { RateLimitClock } from '../../src/adapters/ai/rate-limit.js'
import { batchStatePath, readBatchState } from '../../src/core/batch-state.js'
import { runGroupedPipeline, type GroupedPipelineContext } from '../../src/core/grouped-pipeline.js'
import { transactionJournalPath } from '../../src/lock/transaction.js'
import { parseGroupLock } from '../../src/lock/v8-codec.js'
import { answer, FakeBatches } from '../unit/adapters/ai/batch-fake.js'
import { translationConfig } from '../support/config.js'

vi.mock('../../src/utils/logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() }) }))
const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

function fakeClock(): RateLimitClock {
  let now = Date.parse('2026-11-19T10:00:00.000Z')
  return { now: () => now, sleep: async (ms) => { now += ms } }
}

/** Synchronous model: records each prompt and answers every item */
function syncModel(calls: string[], receipt: string) {
  return new MockLanguageModelV4({
    provider: 'anthropic.messages',
    modelId: 'claude-sonnet-5-5',
    doGenerate: async (options) => {
      expect(await readFile(receipt, 'utf8')).toBe('')
      const prompt = options.prompt.filter(message => message.role === 'user').flatMap(message => message.content)
        .flatMap(part => part.type === 'text' ? [part.text] : []).join('')
      calls.push(prompt)
      const ids = z.object({ items: z.array(z.object({ id: z.string() })) }).parse(JSON.parse(prompt)).items.map(item => item.id)
      return {
        content: [{ type: 'text', text: JSON.stringify({ items: ids.map(id => ({ id, text: `Synchron ${id}` })) }) }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 100, text: 100, reasoning: 0 } },
        response: { modelId: 'claude-sonnet-5-5' },
        warnings: [],
      }
    },
  })
}

async function fixture(source: Record<string, string>) {
  const cwd = await mkdtemp(resolve('.grouped-batch-resume-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify(source))
  const config = { sourceLocale: 'en', targetLocales: ['de', 'fr'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'custom-test' }
  const client = new FakeBatches()
  const lockFile = join(cwd, '.lexaflow-lock.json')
  const priceLookup = ({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }) => inputTokens + outputTokens === 0 ? 0 : 1
  const run = (calls: string[]): GroupedPipelineContext => {
    const adapter = new AiAdapter(AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'not-a-real-key', tier: 'paid', model: 'claude-sonnet-5-5', review: false, batchSize: 1 }),
      translationConfig({ concurrency: 1, retries: 1, failureMode: 'continue' }), { model: syncModel(calls, `${lockFile}.lexaflow-provider-pending`), batchClient: client, clock: fakeClock(), priceLookup })
    vi.spyOn(adapter, 'checkStatus').mockResolvedValue({ available: true })
    return { cwd, config, sources: [{ file: 'source.json', namespace: '' }], createAdapter: () => adapter }
  }
  const outputPath = (locale: string) => join(cwd, 'out', `${locale}.json`)
  const output = async (locale: string) => z.record(z.string(), z.string()).parse(JSON.parse(await readFile(outputPath(locale), 'utf8')))
  const lock = async () => parseGroupLock(await readFile(lockFile, 'utf8'), lockFile)
  return { client, run, output, outputPath, lock, journal: transactionJournalPath(lockFile), stateFile: batchStatePath(lockFile) }
}

describe('grouped pipeline: Message Batch resume after a partial commit', () => {
  it('applies the remaining paid results on the rerun without a sync call for them and then removes the record', async () => {
    const { client, run, output, stateFile } = await fixture({ shelf: 'Shelf', loans: 'Loans', returns: 'Returns' })
    // The first request of de errors in the batch; its synchronous retry is over the cap
    client.outcome = (request, index) => index === 0 ? { type: 'errored', error: { type: 'overloaded_error' } } : { type: 'succeeded', message: {
      id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: JSON.stringify({ items: [{ id: '1', text: `Batch ${request.custom_id.slice(3, 5)}` }] }) }],
      usage: { input_tokens: 1000, output_tokens: 100 } } }
    // 1 per paid request: the 5 billed batch results cost 2.5, the sync retry 1 would exceed the cap of 3
    const first: string[] = []
    const stopped = await runGroupedPipeline(run(first), { batch: true, maxCost: 3 })
    expect(stopped.stopped).toMatchObject({ reason: 'budget' })
    expect(first).toHaveLength(0)
    // de: the two paid results after the stop are applied and written; fr is not reached
    expect(Object.values(await output('de'))).toEqual(['Batch de', 'Batch de'])
    expect(await readBatchState(stateFile)).toBeDefined()

    const second: string[] = []
    const resumed = await runGroupedPipeline(run(second), { batch: true })
    expect(client.calls.filter(call => call === 'create')).toHaveLength(1)
    expect(resumed.batch).toMatchObject({ submitted: 0, replayable: 3 })
    // only the request that errored in the batch goes synchronously
    expect(second).toHaveLength(1)
    expect(second[0]).toContain('"text":"Loans"')
    expect(Object.values(await output('fr'))).toEqual(['Batch fr', 'Batch fr', 'Batch fr'])
    expect(Object.values(await output('de')).sort()).toEqual(['Batch de', 'Batch de', 'Synchron 1'])
    expect(await readBatchState(stateFile)).toBeUndefined()
  })

  it.each(['conflict', 'committed'] as const)('replays paid results after a %s write failure without a second charge', async failure => {
    const f = await fixture({ shelf: 'Shelf' })
    f.client.outcome = request => ({ type: 'succeeded', message: answer(request.params, () => `Batch ${request.custom_id.slice(3, 5)}`) })
    const calls: string[] = []
    const context = f.run(calls)
    const edited = '{"manual":"Human edit"}\n'
    context.transactionBarrier = async (point, journal) => {
      if (failure === 'conflict' && point === 'staged' && journal.locale === 'fr') await writeFile(f.outputPath('fr'), edited)
      if (failure === 'committed' && point === 'committed' && journal.locale === 'de') throw new Error('Write interrupted')
    }
    const first = await runGroupedPipeline(context, { batch: true })
    expect(first).toMatchObject({ translated: 1, pending: 1, failed: failure === 'conflict' ? 1 : 0,
      usage: { total: { requests: 2, costUsd: 1, paidEquivalentUsd: 1 } } })
    expect(first.diagnostics).toContainEqual(expect.objectContaining({ code: failure === 'conflict' ? 'OUTPUT_CHANGED' : 'RECOVERY_REQUIRED' }))
    expect(await f.output('de')).toEqual({ shelf: 'Batch de' })
    if (failure === 'conflict') expect(await readFile(f.outputPath('fr'), 'utf8')).toBe(edited)
    else {
      await expect(readFile(f.outputPath('fr'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(f.journal, 'utf8')).toContain('committed')
    }
    const groupId = '["",["shelf"]]'
    const saved = await f.lock()
    expect(Object.keys(saved.groups[groupId]?.targets ?? {})).toEqual(['de'])
    expect(await readBatchState(f.stateFile)).toMatchObject({ batches: [{ id: 'msgbatch_1' }] })

    const resumed = await runGroupedPipeline(f.run(calls), { batch: true })
    expect(resumed).toMatchObject({ translated: 1, pending: 0, failed: 0, batch: { submitted: 0, resumed: 2, replayable: 1 } })
    expect(f.client.calls.filter(call => call === 'create' || call.startsWith('results '))).toEqual(['create', 'results msgbatch_1', 'results msgbatch_1'])
    expect(calls).toEqual([])
    expect(await f.output('de')).toEqual({ shelf: 'Batch de' })
    expect(await f.output('fr')).toEqual({ shelf: 'Batch fr', ...(failure === 'conflict' ? { manual: 'Human edit' } : {}) })
    const complete = await f.lock()
    expect(complete.revision).toBeGreaterThan(saved.revision)
    expect(complete.groups[groupId]?.targets).toMatchObject({ de: saved.groups[groupId]?.targets.de, fr: { origin: 'machine' } })
    expect(await readBatchState(f.stateFile)).toBeUndefined()
    await expect(readFile(f.journal)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
