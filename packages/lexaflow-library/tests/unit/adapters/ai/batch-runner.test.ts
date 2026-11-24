import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BatchApiError, type BatchClient, type BatchInfo, type BatchRequestInput } from '../../../../src/adapters/ai/batch-client.js'
import { BatchRunner, batchCustomId, batchItemHash, endpointHash } from '../../../../src/adapters/ai/batch-runner.js'
import type { CapturedRequest } from '../../../../src/adapters/ai/batch-runner.js'
import { BatchStateError, readBatchState, writeBatchState } from '../../../../src/core/batch-state.js'
import { ExecutionStoppedError } from '../../../../src/core/execution-control.js'
import type { RateLimitClock } from '../../../../src/adapters/ai/rate-limit.js'
import { FakeBatches } from './batch-fake.js'

const ENDPOINT = 'https://api.anthropic.com/v1'
const DAY = 24 * 60 * 60_000

function captured(count: number, locale = 'fr'): CapturedRequest[] {
  return Array.from({ length: count }, (_, index) => {
    const bodyHash = `${locale}${index}`.padEnd(64, '0')
    return {
      customId: batchCustomId(locale, index + 1, bodyHash), locale, bodyHash, requestKey: `key-${locale}-${index}`, items: [batchItemHash(`${locale}-${index}`)],
      params: { model: 'claude-sonnet-5-5', max_tokens: 1000, messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify({ items: [{ id: '1' }, { id: '2' }] }) }] }] },
    }
  })
}

function fakeClock(start = '2026-11-19T10:00:00.000Z'): RateLimitClock & { slept: number[]; advance(ms: number): void } {
  let now = Date.parse(start)
  const slept: number[] = []
  return { slept, now: () => now, sleep: async (ms) => { slept.push(ms); now += ms }, advance: (ms) => { now += ms } }
}

let dir: string
let stateFile: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lexaflow-batch-runner-'))
  stateFile = join(dir, '.lexaflow-batch.json')
})
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

function runner(client: BatchClient, clock = fakeClock(), extra: { signal?: AbortSignal; model?: string; endpoint?: string } = {}) {
  const logs: string[] = []
  const instance = new BatchRunner({
    client, stateFile, model: extra.model ?? 'claude-sonnet-5-5', endpoint: extra.endpoint ?? ENDPOINT, clock,
    log: message => logs.push(message), priceOf: usage => (usage.input_tokens * 2 + usage.output_tokens * 10) / 1_000_000 * 0.5,
    ...(extra.signal === undefined ? {} : { signal: extra.signal }),
  })
  return { instance, logs }
}

const run = (instance: BatchRunner, requests: CapturedRequest[], extra: { timeoutMs?: number; maxCostUsd?: number; followUpUsd?: number; batchRequestUsd?: number; adopt?: string } = {}) =>
  instance.run({ captured: requests, betas: [], timeoutMs: extra.timeoutMs ?? DAY, ...extra })

describe('BatchRunner', () => {
  it('rides out transient errors while polling and downloading results', async () => {
    const client = new FakeBatches()
    client.pollsBeforeEnd = 2
    const failures = [
      new BatchApiError(503, 'unavailable'),
      new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }),
      new BatchApiError(429, 'busy'),
    ]
    const retrieve = client.retrieve.bind(client)
    let retrieves = 0
    client.retrieve = async (id) => {
      retrieves++
      if (retrieves === 2 || retrieves === 3) throw failures[retrieves - 2]!
      return retrieve(id)
    }
    const results = client.results.bind(client)
    let downloads = 0
    client.results = async (info) => {
      if (downloads++ === 0) throw failures[2]!
      return results(info)
    }
    const clock = fakeClock()
    const { instance } = runner(client, clock)
    const result = await run(instance, captured(2))
    expect(result.replays.size).toBe(2)
    expect(downloads).toBe(2)
  })

  it('fails after persistent poll errors and at once on a non-transient one', async () => {
    const client = new FakeBatches()
    const clock = fakeClock()
    client.retrieve = async () => { throw new BatchApiError(500, 'down') }
    await expect(run(runner(client, clock).instance, captured(1))).rejects.toThrow('down')
    expect(clock.slept).toEqual([5_000, 10_000, 20_000, 40_000, 80_000])

    const denied = new FakeBatches()
    let calls = 0
    denied.retrieve = async () => { calls++; throw new BatchApiError(401, 'denied') }
    await rm(stateFile, { force: true })
    await expect(run(runner(denied).instance, captured(1))).rejects.toThrow('denied')
    expect(calls).toBe(1)
  })

  it('records the batch before create, then its id, and maps the results by custom_id', async () => {
    const client = new FakeBatches()
    let recordedBeforeCreate: unknown
    client.afterCreate = () => { recordedBeforeCreate = structuredClone(client.calls) }
    const original = client.create.bind(client)
    client.create = async (requests: readonly BatchRequestInput[]) => {
      const state = await readBatchState(stateFile)
      expect(state?.batches).toEqual([expect.objectContaining({ id: null, status: 'submitting' })])
      return original(requests)
    }
    const { instance, logs } = runner(client)
    const result = await run(instance, captured(3))
    expect(recordedBeforeCreate).toEqual(['create'])
    expect(result.submitted).toBe(3)
    expect([...result.replays.keys()]).toEqual(['key-fr-0', 'key-fr-1', 'key-fr-2'])
    expect(result.costUsd).toBeCloseTo(3 * (1000 * 2 + 100 * 10) / 1_000_000 * 0.5, 12)
    const state = await readBatchState(stateFile)
    expect(state).toMatchObject({ version: 1, provider: 'anthropic', model: 'claude-sonnet-5-5', endpointHash: endpointHash(ENDPOINT),
      batches: [{ id: 'msgbatch_1', status: 'ended', requests: [{ locale: 'fr' }, { locale: 'fr' }, { locale: 'fr' }] }] })
    expect(logs).toContain('Batch msgbatch_1: 0/3 done, 0 errored, 0 min')
    expect(logs).toContain('Submitted batch msgbatch_1 with 3 request(s)')
    expect(logs).toContain('Batch msgbatch_1 ended: 3 succeeded, 0 errored, 0 expired, 0 canceled')
    expect(logs.some(log => log.includes('translated synchronously'))).toBe(false)
  })

  it('resumes a batch whose create answer was lost, by request count and creation window, without submitting again', async () => {
    const client = new FakeBatches()
    client.afterCreate = () => { throw new TypeError('fetch failed') }
    await expect(run(runner(client).instance, captured(2))).rejects.toThrow('fetch failed')
    expect((await readBatchState(stateFile))?.batches[0]).toMatchObject({ id: null, status: 'submitting' })
    client.afterCreate = undefined
    const { instance, logs } = runner(client)
    const result = await run(instance, captured(2))
    expect(client.calls.filter(call => call === 'create')).toHaveLength(1)
    expect(logs).toContain('Adopted batch msgbatch_1')
    expect(logs).toContain('Resuming recorded batch (id pending)')
    expect(result).toMatchObject({ submitted: 0, resumed: 2 })
    expect(result.replays.size).toBe(2)
  })

  it('refuses to guess when several or no batches match, and adopts the id it is given', async () => {
    const client = new FakeBatches()
    client.afterCreate = () => { throw new TypeError('fetch failed') }
    await expect(run(runner(client).instance, captured(2))).rejects.toThrow('fetch failed')
    client.afterCreate = undefined
    await client.create(captured(2).map(item => ({ custom_id: item.customId, params: item.params })))
    await expect(run(runner(client).instance, captured(2))).rejects.toMatchObject({
      name: 'BatchStateError', code: 'BATCH_ADOPT_AMBIGUOUS',
      message: expect.stringContaining('Found several batches that may be the submitted one (msgbatch_2, msgbatch_1)'),
    })
    const result = await run(runner(client).instance, captured(2), { adopt: 'msgbatch_2' })
    expect(result.replays.size).toBe(2)
    expect((await readBatchState(stateFile))?.batches[0]?.id).toBe('msgbatch_2')

    await writeBatchState(stateFile, { version: 1, provider: 'anthropic', model: 'claude-sonnet-5-5', endpointHash: endpointHash(ENDPOINT),
      batches: [{ id: null, status: 'submitting', submittedAt: '2026-11-19T10:00:00.000Z', requests: captured(5).map(item => ({ customId: item.customId, locale: 'fr', bodyHash: item.bodyHash, items: item.items })) }] })
    await expect(run(runner(client).instance, captured(5))).rejects.toMatchObject({ code: 'BATCH_ADOPT_AMBIGUOUS', message: expect.stringContaining('not found') })
    expect(client.calls.filter(call => call === 'create')).toHaveLength(2)
  })

  it('follows the adoption cursor and skips a same-age batch with the wrong request count', async () => {
    const client = new FakeBatches()
    const requests = captured(2)
    client.afterCreate = () => { throw new Error('lost create response') }
    await expect(run(runner(client).instance, requests)).rejects.toThrow('lost create response')
    client.afterCreate = undefined
    const first = await client.create([{ custom_id: 'unrelated', params: requests[0]!.params }])
    const second = client.batches.get('msgbatch_1')!.info
    const pages: Array<Parameters<BatchClient['list']>[0]> = []
    const list: BatchClient['list'] = async page => {
      pages.push(page)
      return page.afterId === 'msgbatch_2'
        ? { data: [second], hasMore: false }
        : { data: [first], hasMore: true, lastId: 'msgbatch_2' }
    }
    Object.assign(client, { list })
    await expect(run(runner(client).instance, requests, { adopt: 'msgbatch_2' })).rejects.toMatchObject({
      code: 'BATCH_ADOPT_AMBIGUOUS', message: 'Batch msgbatch_2 has 1 request(s), the record 2',
    })
    const resumed = await run(runner(client).instance, requests)
    expect(pages).toEqual([{ limit: 100 }, { limit: 100, afterId: 'msgbatch_2' }])
    expect(resumed).toMatchObject({ submitted: 0, resumed: 2 })
    expect(resumed.replays.size).toBe(2)
  })

  it('never adopts a batch already recorded for another request', async () => {
    const client = new FakeBatches()
    const original = captured(1)
    await run(runner(client).instance, original)
    const state = await readBatchState(stateFile)
    if (!state) throw new Error('expected recorded batch')
    const pending = captured(1, 'de')
    const lost = await client.create(pending.map(item => ({ custom_id: item.customId, params: item.params })))
    await writeBatchState(stateFile, { ...state, batches: [...state.batches, {
      id: null, status: 'submitting', submittedAt: client.createdAt,
      requests: pending.map(({ customId, locale, bodyHash, items }) => ({ customId, locale, bodyHash, items })),
    }] })
    const { instance, logs } = runner(client)
    const resumed = await run(instance, [...original, ...pending], { adopt: 'msgbatch_1' })
    expect(resumed.replays.size).toBe(2)
    expect((await readBatchState(stateFile))?.batches.map(({ id }) => id)).toEqual(['msgbatch_1', lost.id])
    expect(logs).toContain('Resuming recorded batch msgbatch_1, (id pending)')
    expect(logs.some(log => log.includes('translated synchronously'))).toBe(false)
  })

  it.each([
    { name: 'past the creation window', oldest: '2026-11-19T09:49:59.999Z', cursor: true, pages: 1 },
    { name: 'without a continuation cursor', oldest: '2026-11-19T09:50:00.000Z', cursor: false, pages: 1 },
    { name: 'at the ten-page search limit', oldest: '2026-11-19T09:50:00.000Z', cursor: true, pages: 10 },
  ])('stops searching $name', async ({ oldest, cursor, pages }) => {
    const client = new FakeBatches()
    const requests = captured(2)
    client.afterCreate = () => { throw new Error('lost create response') }
    await expect(run(runner(client).instance, requests)).rejects.toThrow('lost create response')
    const seen: Array<Parameters<BatchClient['list']>[0]> = []
    const newer: BatchInfo = {
      id: 'unrelated-new',
      created_at: '2026-11-19T10:00:00.000Z',
      processing_status: 'in_progress',
      request_counts: { processing: 1, succeeded: 0, errored: 0, expired: 0, canceled: 0 },
    }
    const list: BatchClient['list'] = async page => {
      seen.push(page)
      if (seen.length > pages) throw new Error('adoption search requested an unexpected page')
      return { data: [newer, { ...newer, id: 'unrelated-old', created_at: oldest }], hasMore: true, ...(cursor && { lastId: String(seen.length) }) }
    }
    Object.assign(client, { list })
    await expect(run(runner(client).instance, requests)).rejects.toMatchObject({ code: 'BATCH_ADOPT_AMBIGUOUS', message: expect.stringContaining('not found') })
    expect(seen).toEqual(Array.from({ length: pages }, (_, index) => ({ limit: 100, ...(index > 0 && { afterId: String(index) }) })))
  })

  it('keeps the record when the run is cancelled while polling, and the next run resumes it', async () => {
    const client = new FakeBatches()
    client.pollsBeforeEnd = 3
    const controller = new AbortController()
    const clock = fakeClock()
    const sleep = clock.sleep
    clock.sleep = async (ms) => {
      await sleep(ms)
      controller.abort(new ExecutionStoppedError('CANCELLED'))
    }
    await expect(run(runner(client, clock, { signal: controller.signal }).instance, captured(2))).rejects.toMatchObject({ code: 'CANCELLED' })
    expect((await readBatchState(stateFile))?.batches[0]).toMatchObject({ id: 'msgbatch_1', status: 'in_progress' })
    const result = await run(runner(client).instance, captured(2))
    expect(client.calls.filter(call => call === 'create')).toHaveLength(1)
    expect(result.replays.size).toBe(2)
  })

  it('backs off while polling and stops at the timeout without cancelling', async () => {
    const client = new FakeBatches()
    client.pollsBeforeEnd = 100
    const clock = fakeClock()
    const result = await run(runner(client, clock).instance, captured(1), { timeoutMs: 10 * 60_000 })
    expect(clock.slept).toEqual([30_000, 45_000, 67_500, 101_250, 151_875])
    expect(result.stopped).toEqual({ reason: 'batch', message: expect.stringContaining('still running after 7 min') })
    expect(client.calls.some(call => call.startsWith('cancel'))).toBe(false)
    expect((await readBatchState(stateFile))?.batches[0]?.status).toBe('in_progress')
  })

  it('counts errored, expired, unknown and changed results and never applies them', async () => {
    const client = new FakeBatches()
    client.outcome = (item, index) => index === 0 ? { type: 'errored', error: { type: 'api_error' } } : index === 1 ? { type: 'expired' }
      : { type: 'succeeded', message: { usage: { input_tokens: 10, output_tokens: 1 }, content: [] } }
    client.extraLines = [{ custom_id: 'lf-fr-99-unknown', result: { type: 'succeeded', message: { usage: { input_tokens: 10, output_tokens: 1 } } } }]
    const requests = captured(4)
    const { instance } = runner(client)
    const first = await run(instance, requests)
    const usage = { input_tokens: 10, output_tokens: 1 }
    expect(first.billed).toEqual([{ locale: 'fr', usage }, { locale: 'fr', usage }, { usage }])
    expect(first.costUsd).toBeCloseTo(0.000045, 12)
    const changed = requests.map((item, index) => index === 3 ? { ...item, bodyHash: 'changed'.padEnd(64, '0') } : item)
    const again = await run(runner(client).instance, changed)
    // the changed request no longer matches its recorded body: its result is unused, the unknown id dropped
    expect(again.counts).toEqual({ succeeded: 2, errored: 1, canceled: 0, expired: 1, dropped: 1, unused: 1 })
    expect([...again.replays.keys()]).toEqual(['key-fr-2'])
    const fewer = await run(runner(client).instance, requests.slice(0, 3))
    expect(fewer.counts.unused).toBe(1)
  })

  it('matches resumed requests by locale and body, and settles by the remaining item hashes', async () => {
    const client = new FakeBatches()
    const [first, second] = captured(2)
    if (!first || !second) throw new Error('expected two captured requests')
    await run(runner(client).instance, [{ ...first, items: [...first.items, batchItemHash('already written')] }, second])
    const sameBodyOtherLocale = { ...first, locale: 'de', requestKey: 'other-locale' }
    const changedBody = { ...first, bodyHash: 'b'.repeat(64), requestKey: 'changed-body' }
    const { instance, logs } = runner(client)
    const resumed = await run(instance, [changedBody, sameBodyOtherLocale])
    expect(resumed.replays.size).toBe(0)
    expect(resumed.counts.unused).toBe(2)
    expect(resumed.settlement).toEqual([
      { customId: first.customId, locale: 'fr', planned: true },
      { customId: second.customId, locale: 'fr', planned: false },
    ])
    expect(logs).toContain('2 request(s) are not part of the recorded batch; they are translated synchronously')
  })

  it('keeps unpriced results pending when a cost cap cannot be verified', async () => {
    const client = new FakeBatches()
    client.outcome = (_request, index) => ({ type: 'succeeded', message: { usage: index === 1 ? { input_tokens: -1, output_tokens: 1 } : { input_tokens: 10, output_tokens: 1 } } })
    const requests = captured(3)
    const result = await run(runner(client).instance, requests, { maxCostUsd: 10 })
    expect(result.costUsd).toBeNull()
    expect(result.stopped).toMatchObject({ reason: 'budget', message: expect.stringContaining('no price data') })
    expect((await readBatchState(stateFile))?.batches[0]?.counted).toBeUndefined()
    const resumed = await run(runner(client).instance, requests)
    expect(resumed).toMatchObject({ resumed: 3, submitted: 0, costUsd: null })
    expect(resumed.replays.size).toBe(3)
    expect((await readBatchState(stateFile))?.batches[0]?.counted).toBe(true)
  })

  it('stops before the follow-ups when the batch cost plus the expected follow-ups exceed the cap, keeping the record', async () => {
    const client = new FakeBatches()
    const first = await run(runner(client).instance, captured(4), { maxCostUsd: 0.006, followUpUsd: 0.001 })
    expect(first.costUsd).toBeCloseTo(0.006, 12)
    expect(first.stopped).toEqual({ reason: 'budget', message: expect.stringContaining('exceed budget $0.01') })
    expect(await readBatchState(stateFile)).toBeDefined()
    const raised = await run(runner(client).instance, captured(4), { maxCostUsd: 0.01, followUpUsd: 0.001 })
    expect(raised.stopped).toBeUndefined()
    expect(client.calls.filter(call => call === 'create')).toHaveLength(1)
  })

  it('applies results when the observed batch cost equals the cap', async () => {
    const result = await run(runner(new FakeBatches()).instance, captured(1), { maxCostUsd: 0.0015 })
    expect(result.costUsd).toBe(0.0015)
    expect(result.stopped).toBeUndefined()
  })

  it('removes the record when create is refused and keeps it when the answer is unknown', async () => {
    const client = new FakeBatches()
    client.create = async () => { throw new BatchApiError(400, 'invalid request') }
    await expect(run(runner(client).instance, captured(1))).rejects.toThrow('invalid request')
    expect(await readBatchState(stateFile)).toBeUndefined()
    client.create = async () => { throw new BatchApiError(529, 'overloaded') }
    await expect(run(runner(client).instance, captured(1))).rejects.toThrow('overloaded')
    expect((await readBatchState(stateFile))?.batches[0]?.id).toBeNull()
  })

  it.each([399, 408, 429, 500])('retains a pending submission after create returns HTTP %d', async status => {
    const client = new FakeBatches()
    client.create = async () => { throw new BatchApiError(status, 'uncertain create result') }
    await expect(run(runner(client).instance, captured(1))).rejects.toThrow('uncertain create result')
    expect((await readBatchState(stateFile))?.batches[0]).toMatchObject({ id: null, status: 'submitting' })
  })

  it('leaves storage and the provider untouched when there is nothing to submit', async () => {
    const client = new FakeBatches()
    const { instance } = runner(client)
    expect(await run(instance, [])).toEqual({
      replays: new Map(), submitted: 0, resumed: 0, counts: { succeeded: 0, errored: 0, canceled: 0, expired: 0, dropped: 0, unused: 0 },
      costUsd: 0, billed: [], earlierCostUsd: 0, settlement: [],
    })
    expect(await instance.cancel('discard', DAY)).toBe('No recorded batch')
    expect(await readBatchState(stateFile)).toBeUndefined()
    expect(client.calls).toEqual([])
  })

  it('cancels a running batch and waits until it ended; discard also removes the record', async () => {
    const client = new FakeBatches()
    client.pollsBeforeEnd = 100
    const clock = fakeClock()
    await run(runner(client, clock).instance, captured(2), { timeoutMs: 60_000 })
    client.batches.get('msgbatch_1')!.polls = 2
    const message = await runner(client, clock).instance.cancel('cancel', DAY)
    expect(client.calls).toContain('cancel msgbatch_1')
    expect(message).toMatch(/^Cancel requested for batch msgbatch_1; Batch ended;/)
    expect((await readBatchState(stateFile))?.batches[0]?.status).toBe('ended')
    const resumed = await run(runner(client, clock).instance, captured(2))
    expect(resumed.counts.canceled).toBe(2)
    expect(resumed.replays.size).toBe(0)
    expect(await runner(client, clock).instance.cancel('discard', DAY)).toContain('discarded')
    expect(client.calls.filter(call => call === 'cancel msgbatch_1')).toHaveLength(1)
    expect(await readBatchState(stateFile)).toBeUndefined()
  })

  it('keeps a still-canceling batch available for a later attempt', async () => {
    const client = new FakeBatches()
    client.pollsBeforeEnd = 100
    const clock = fakeClock()
    const { instance } = runner(client, clock)
    await run(instance, captured(2), { timeoutMs: 0 })
    await expect(instance.cancel('discard', 30_000)).rejects.toMatchObject({
      code: 'BATCH_OPEN', message: 'Batch msgbatch_1 is still canceling; rerun the command later',
    })
    expect(clock.slept).toEqual([30_000])
    expect((await readBatchState(stateFile))?.batches[0]).toMatchObject({ id: 'msgbatch_1', status: 'canceling' })
  })

  it('stops when the recorded results expired instead of paying again silently', async () => {
    const client = new FakeBatches()
    const clock = fakeClock()
    await run(runner(client, clock).instance, captured(1))
    clock.advance(30 * DAY)
    await expect(run(runner(client, clock).instance, captured(1))).rejects.toMatchObject({ code: 'BATCH_RESULTS_EXPIRED', message: expect.stringContaining('billed') })
    expect(client.calls.filter(call => call === 'create')).toHaveLength(1)
    expect(await runner(client, clock).instance.cancel('discard', DAY)).toContain('discarded')
    expect((await run(runner(client, clock).instance, captured(1))).submitted).toBe(1)
  })

  it('cancels a batch without a recorded id only with --batch-adopt; discard without it only drops the record', async () => {
    const client = new FakeBatches()
    client.pollsBeforeEnd = 100
    const clock = fakeClock()
    client.afterCreate = () => { throw new Error('connection reset') }
    await expect(run(runner(client, clock).instance, captured(2))).rejects.toThrow('connection reset')
    expect((await readBatchState(stateFile))?.batches[0]?.id).toBeNull()
    await expect(runner(client, clock).instance.cancel('cancel', DAY)).rejects.toMatchObject({ code: 'BATCH_ADOPT_AMBIGUOUS' })
    expect(client.calls).not.toContain('list')
    const message = await runner(client, clock).instance.cancel('discard', DAY)
    expect(message).toContain('may still be running')
    expect(client.calls.some(call => call.startsWith('cancel'))).toBe(false)
    expect(await readBatchState(stateFile)).toBeUndefined()
  })

  it('cancels an explicitly adopted batch whose id was lost', async () => {
    const client = new FakeBatches()
    client.pollsBeforeEnd = 100
    const clock = fakeClock()
    client.afterCreate = () => { throw new Error('connection reset') }
    await expect(run(runner(client, clock).instance, captured(2))).rejects.toThrow('connection reset')
    // one retrieve to adopt, one still running before the cancel
    client.batches.get('msgbatch_1')!.polls = 2
    await runner(client, clock).instance.cancel('discard', DAY, 'msgbatch_1')
    expect(client.calls).toContain('cancel msgbatch_1')
    expect(await readBatchState(stateFile)).toBeUndefined()
  })

  it('drops only the record without an id with --batch-discard-pending, so paid chunks stay', async () => {
    const client = new FakeBatches()
    const clock = fakeClock()
    await writeBatchState(stateFile, { version: 1, provider: 'anthropic', model: 'claude-sonnet-5-5', endpointHash: endpointHash(ENDPOINT), batches: [
      { id: 'msgbatch_9', status: 'ended', submittedAt: '2026-11-19T10:00:00.000Z', requests: [{ customId: 'lf-fr-1-a', locale: 'fr', bodyHash: 'a'.repeat(64), items: ['a'.repeat(16)] }] },
      { id: null, status: 'submitting', submittedAt: '2026-11-19T10:00:00.000Z', requests: [{ customId: 'lf-fr-2-b', locale: 'fr', bodyHash: 'b'.repeat(64), items: ['b'.repeat(16)] }] },
    ] })
    const message = await runner(client, clock).instance.cancel('discard-pending', DAY)
    expect(message).toContain('Kept 1 recorded batch')
    expect((await readBatchState(stateFile))?.batches.map(record => record.id)).toEqual(['msgbatch_9'])
    expect(client.calls).toEqual([])
  })

  it('keeps a batch with an id under --batch-discard-pending also with --batch-adopt', async () => {
    const client = new FakeBatches()
    client.pollsBeforeEnd = 0
    client.outcome = () => ({ type: 'expired' })
    await client.create([{ custom_id: 'lf-fr-2-b', params: {} }])
    await writeBatchState(stateFile, { version: 1, provider: 'anthropic', model: 'claude-sonnet-5-5', endpointHash: endpointHash(ENDPOINT), batches: [
      { id: 'msgbatch_9', status: 'ended', submittedAt: '2026-11-19T10:00:00.000Z', requests: [{ customId: 'lf-fr-1-a', locale: 'fr', bodyHash: 'a'.repeat(64), items: ['a'.repeat(16)] }] },
      { id: null, status: 'submitting', submittedAt: '2026-11-19T10:00:00.000Z', requests: [{ customId: 'lf-fr-2-b', locale: 'fr', bodyHash: 'b'.repeat(64), items: ['b'.repeat(16)] }] },
    ] })
    await runner(client).instance.cancel('discard-pending', DAY, 'msgbatch_1')
    expect((await readBatchState(stateFile))?.batches.map(record => record.id)).toEqual(['msgbatch_9'])
    expect(client.calls.some(call => call.includes('msgbatch_9'))).toBe(false)
  })

  it.each(['2026-11-19T09:50:00.000Z', '2026-11-19T10:10:00.000Z'])('includes the submission window boundary %s', async (createdAt) => {
    const client = new FakeBatches()
    client.createdAt = '2026-11-19T10:11:00.000Z'
    client.afterCreate = () => { throw new Error('connection reset') }
    await expect(run(runner(client).instance, captured(2))).rejects.toThrow('connection reset')
    client.afterCreate = undefined
    await expect(run(runner(client).instance, captured(2))).rejects.toMatchObject({ code: 'BATCH_ADOPT_AMBIGUOUS', message: expect.stringContaining('not found') })
    client.batches.get('msgbatch_1')!.info.created_at = createdAt
    expect((await run(runner(client).instance, captured(2))).replays.size).toBe(2)
  })

  it('prices unanswered requests at synchronous price in the cap check after the results', async () => {
    const client = new FakeBatches()
    client.outcome = (request, index) => index === 0 ? { type: 'errored', error: { type: 'overloaded_error' } } : { type: 'succeeded', message: { usage: { input_tokens: 1000, output_tokens: 100 } } }
    const first = await run(runner(client).instance, captured(2))
    expect(first.billed).toHaveLength(1)
    // resumed: the batch cost was counted by the first run; one errored and one not recorded request at $0.01 batch price cost $0.02 each synchronously
    const result = await run(runner(client).instance, [...captured(2), ...captured(1, 'de')], { maxCostUsd: 0.039, followUpUsd: 0, batchRequestUsd: 0.01 })
    expect(result.stopped).toMatchObject({ reason: 'budget', message: expect.stringContaining('Batch cost $0.00 plus expected follow-ups $0.04') })
    expect(result).toMatchObject({ billed: [], costUsd: 0, earlierCostUsd: first.costUsd })
  })

  it('leaves the batch cost to the rerun after a stop at the cap check', async () => {
    const client = new FakeBatches()
    client.outcome = () => ({ type: 'succeeded', message: { usage: { input_tokens: 1000, output_tokens: 100 } } })
    const stopped = await run(runner(client).instance, captured(2), { maxCostUsd: 0.001 })
    expect(stopped.stopped).toMatchObject({ reason: 'budget' })
    expect((await readBatchState(stateFile))?.batches[0]?.counted).toBeUndefined()
    const same = await run(runner(client).instance, captured(2), { maxCostUsd: 0.001 })
    expect(same.stopped).toMatchObject({ reason: 'budget' })
    expect(same.costUsd).toBeCloseTo(stopped.costUsd!, 10)
    const higher = await run(runner(client).instance, captured(2), { maxCostUsd: 1 })
    expect(higher.stopped).toBeUndefined()
    expect((await readBatchState(stateFile))?.batches[0]?.counted).toBe(true)
  })

  it('refuses a record of another model or endpoint and a broken state file', async () => {
    const client = new FakeBatches()
    await run(runner(client).instance, captured(1))
    await expect(run(runner(client, fakeClock(), { model: 'claude-haiku-5-5' }).instance, captured(1))).rejects.toMatchObject({ code: 'BATCH_STATE_MISMATCH' })
    await expect(run(runner(client, fakeClock(), { endpoint: 'https://other.example/v1' }).instance, captured(1))).rejects.toMatchObject({ code: 'BATCH_STATE_MISMATCH' })
    await expect(runner(client, fakeClock(), { endpoint: ENDPOINT + '///' }).instance.read()).resolves.toBeDefined()
    await writeFile(stateFile, '{"version":1')
    await expect(readBatchState(stateFile)).rejects.toBeInstanceOf(BatchStateError)
  })

  it('splits requests into batches within the documented limits', () => {
    expect(batchCustomId('pt-BR', 12, 'a'.repeat(64))).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(batchCustomId('x'.repeat(80), 999_999, 'a'.repeat(64)).length).toBeLessThanOrEqual(64)
  })
})
