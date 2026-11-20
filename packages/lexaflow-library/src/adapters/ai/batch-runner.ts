import { createHash } from 'node:crypto'
import { z } from 'zod'
import { BATCH_STATE_VERSION, BatchStateError, readBatchState, removeBatchState, writeBatchState } from '../../core/batch-state.js'
import type { BatchRecord, BatchState } from '../../core/batch-state.js'
import { throwIfExecutionStopped, waitForExecution, type ExecutionControlOptions } from '../../core/execution-control.js'
import { BatchApiError } from './batch-client.js'
import type { BatchClient, BatchInfo, BatchResultLine } from './batch-client.js'
import type { RateLimitClock } from './rate-limit.js'
import { BATCH_PRICE_FACTOR } from './usage.js'
import { isNetworkError } from '../../utils/retry.js'

/** Documented limits: 100,000 requests or 256 MB per batch; split earlier to stay clear of the size limit */
export const BATCH_MAX_REQUESTS = 100_000
export const BATCH_MAX_BYTES = 200 * 1024 * 1024
/** Results stay downloadable for 29 days after the batch was created */
const RESULTS_KEPT_MS = 29 * 24 * 60 * 60 * 1000
const POLL_FIRST_MS = 30_000
const POLL_MAX_MS = 300_000
const POLL_GROWTH = 1.5
/** Creation window searched when a crash lost the id of a submitted batch; wide enough for clock skew */
const ADOPT_BEFORE_MS = 10 * 60_000
const ADOPT_AFTER_MS = 10 * 60_000
const ADOPT_MAX_PAGES = 10
/** Retries of a read-only Batches API call after a 429, 5xx or network error: 5, 10, 20, 40, 80 s */
const TRANSIENT_RETRIES = 5
const TRANSIENT_FIRST_MS = 5_000

function isTransientBatchError(error: unknown): boolean {
  if (error instanceof BatchApiError) return error.status === 429 || error.status >= 500
  return isNetworkError(error)
}

export interface CapturedRequest {
  customId: string
  locale: string
  bodyHash: string
  /** Identity of the adapter request this answers: model, schema, instructions and payload */
  requestKey: string
  /** `batchItemHash` of every item id it translates */
  items: string[]
  params: Record<string, unknown>
}

export interface BatchReplay {
  customId: string
  bodyHash: string
  message: Record<string, unknown>
}

export interface BatchRunCounts {
  succeeded: number
  errored: number
  canceled: number
  expired: number
  /** Results with an unknown custom_id or a body hash that does not match: never applied */
  dropped: number
  /** Results whose request is no longer planned (source or config changed since submitting) */
  unused: number
}

/** A recorded request: settled once its locale was written, or when no current request matches it */
export interface BatchSettlement {
  customId: string
  locale: string
  planned: boolean
}

export interface BatchRunResult {
  replays: Map<string, BatchReplay>
  submitted: number
  resumed: number
  counts: BatchRunCounts
  /** Real cost of every succeeded result at batch prices, also unused and dropped ones; null when a price is unknown */
  costUsd: number | null
  /**
   * Raw usage of every succeeded (billed) result not counted by an earlier run, with the recorded locale. Errored,
   * canceled and expired requests are not billed (Message Batches docs, "Retrieving batch results")
   */
  billed: Array<{ locale?: string; usage: Record<string, unknown> }>
  /** Cost of results an earlier run already counted */
  earlierCostUsd: number
  settlement: BatchSettlement[]
  stopped?: { reason: 'budget' | 'batch'; message: string }
}

/** `cancel` drops the batch without a record; `discard-pending` only drops records whose batch id was never recorded */
export type BatchCancelMode = 'cancel' | 'discard' | 'discard-pending'

export interface BatchRunnerOptions extends ExecutionControlOptions {
  client: BatchClient
  stateFile: string
  model: string
  endpoint: string
  clock: RateLimitClock
  log: (message: string) => void
  /** Batch price of one succeeded message from its usage */
  priceOf: (usage: BatchUsage) => number | null
}

export interface BatchRunOptions {
  captured: readonly CapturedRequest[]
  betas: readonly string[]
  timeoutMs: number
  adopt?: string
  maxCostUsd?: number
  /** Expected cost of the synchronous follow-ups, checked with the batch cost against `maxCostUsd` */
  followUpUsd?: number
  /** Estimated batch price of one request; a request the batch does not answer costs it at synchronous price */
  batchRequestUsd?: number
}

const UsageSchema = z.object({
  input_tokens: z.number().nonnegative(),
  output_tokens: z.number().nonnegative(),
  cache_read_input_tokens: z.number().nonnegative().nullable().optional(),
  cache_creation_input_tokens: z.number().nonnegative().nullable().optional(),
})
export type BatchUsage = z.infer<typeof UsageSchema>

/** Short hash of an item id for the state file */
export function batchItemHash(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 16)
}

const matchKey = (locale: string, bodyHash: string) => `${locale}\u0000${bodyHash}`

export function endpointHash(endpoint: string): string {
  return createHash('sha256').update(endpoint.replace(/\/+$/, '')).digest('hex')
}

/** `lf-<locale>-<index>-<body hash prefix>`, within the documented `^[a-zA-Z0-9_-]{1,64}$` */
export function batchCustomId(locale: string, index: number, bodyHash: string): string {
  return `lf-${locale.replace(/[^a-zA-Z0-9-]/g, '_').slice(0, 24)}-${index}-${bodyHash.slice(0, 20)}`
}

const total = (info: BatchInfo) => info.request_counts.processing + info.request_counts.succeeded
  + info.request_counts.errored + info.request_counts.canceled + info.request_counts.expired

function splitRequests(captured: readonly CapturedRequest[]): CapturedRequest[][] {
  const chunks: CapturedRequest[][] = []
  let chunk: CapturedRequest[] = []
  let bytes = 0
  for (const request of captured) {
    const size = Buffer.byteLength(JSON.stringify({ custom_id: request.customId, params: request.params }))
    if (chunk.length && (chunk.length >= BATCH_MAX_REQUESTS || bytes + size > BATCH_MAX_BYTES)) {
      chunks.push(chunk)
      chunk = []
      bytes = 0
    }
    chunk.push(request)
    bytes += size
  }
  if (chunk.length) chunks.push(chunk)
  return chunks
}

/** A 4xx answer to `create` (other than 408 and 429) means the batch was not created */
function notCreated(error: unknown): boolean {
  return error instanceof BatchApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429
}

export class BatchRunner {
  constructor(private readonly options: BatchRunnerOptions) {}

  async read(): Promise<BatchState | undefined> {
    const state = await readBatchState(this.options.stateFile)
    if (state === undefined) return undefined
    if (state.model !== this.options.model || state.endpointHash !== endpointHash(this.options.endpoint)) {
      throw new BatchStateError('BATCH_STATE_MISMATCH', 'The recorded batch was submitted with another model or endpoint; rerun with that setup or use --batch-discard', this.options.stateFile)
    }
    return state
  }

  /** Resumes the recorded batch, or submits the captured requests when none is recorded */
  async run(input: BatchRunOptions): Promise<BatchRunResult> {
    const counts: BatchRunCounts = { succeeded: 0, errored: 0, canceled: 0, expired: 0, dropped: 0, unused: 0 }
    const empty = (submitted = 0, resumed = 0): BatchRunResult => ({ replays: new Map(), submitted, resumed, counts, costUsd: 0, billed: [], earlierCostUsd: 0, settlement: [] })
    let state = await this.read()
    if (state !== undefined && state.batches.some(record => this.options.clock.now() - Date.parse(record.submittedAt) > RESULTS_KEPT_MS)) {
      throw new BatchStateError('BATCH_RESULTS_EXPIRED', 'The recorded batch results expired (kept 29 days); the earlier batch was billed. Rerun with --batch-discard to drop the record, then --batch to submit again', this.options.stateFile)
    }
    let submitted = 0
    let resumed = 0
    if (state === undefined) {
      if (input.captured.length === 0) return empty()
      state = await this.submit(input.captured, input.betas)
      submitted = input.captured.length
    } else {
      resumed = state.batches.reduce((sum, record) => sum + record.requests.length, 0)
      this.options.log(`Resuming recorded batch ${state.batches.map(record => record.id ?? '(id pending)').join(', ')}`)
    }
    for (const record of state.batches) if (record.id === null) await this.adopt(state, record, input.adopt)
    const started = this.options.clock.now()
    const ended = new Map<BatchRecord, BatchInfo>()
    for (const record of state.batches) {
      const info = await this.poll(state, record, started + input.timeoutMs)
      if (info !== undefined) ended.set(record, info)
      else {
        const minutes = Math.round((this.options.clock.now() - started) / 60_000)
        return { ...empty(submitted, resumed), costUsd: null, stopped: { reason: 'batch', message: `Batch ${record.id} still running after ${minutes} min; rerun with --batch to resume it (nothing is submitted again)` } }
      }
    }
    const recorded = new Map(state.batches.flatMap(record => record.requests).map(request => [request.customId, request]))
    // Matched by content, not by position: after a partial commit the remaining requests have other indexes
    const current = new Map(input.captured.map(request => [matchKey(request.locale, request.bodyHash), request]))
    const recordedKeys = new Set([...recorded.values()].map(request => matchKey(request.locale, request.bodyHash)))
    const notRecorded = input.captured.filter(request => !recordedKeys.has(matchKey(request.locale, request.bodyHash))).length
    if (resumed > 0 && notRecorded > 0) this.options.log(`${notRecorded} request(s) are not part of the recorded batch; they are translated synchronously`)
    const replays = new Map<string, BatchReplay>()
    const billed: BatchRunResult['billed'] = []
    let costUsd: number | null = 0
    let earlierCostUsd = 0
    for (const record of state.batches) {
      const info = ended.get(record)
      if (info === undefined) continue
      throwIfExecutionStopped(this.options)
      const lines = await this.transient(() => this.options.client.results(info, this.options.signal))
      for (const line of lines) {
        const known = recorded.get(line.custom_id)
        if (line.result.type === 'succeeded') {
          const price = this.price(line)
          if (record.counted) earlierCostUsd += price ?? 0
          else {
            costUsd = costUsd === null || price === null ? null : costUsd + price
            billed.push({ ...(known === undefined ? {} : { locale: known.locale }), usage: z.record(z.string(), z.unknown()).catch({}).parse(line.result.message.usage) })
          }
        }
        if (known === undefined) { counts.dropped++; continue }
        if (line.result.type !== 'succeeded') { counts[line.result.type]++; continue }
        counts.succeeded++
        const planned = current.get(matchKey(known.locale, known.bodyHash))
        if (planned === undefined) { counts.unused++; continue }
        replays.set(planned.requestKey, { customId: line.custom_id, bodyHash: known.bodyHash, message: line.result.message })
      }
    }
    // Open while any of its items is still pending, whether or not its request can be rebuilt
    const pending = new Map<string, Set<string>>()
    for (const request of input.captured) for (const item of request.items) {
      const items = pending.get(request.locale) ?? new Set<string>()
      items.add(item)
      pending.set(request.locale, items)
    }
    const settlement = [...recorded.values()].map(request => ({ customId: request.customId, locale: request.locale, planned: request.items.some(item => pending.get(request.locale)?.has(item) === true) }))
    const result: BatchRunResult = { replays, submitted, resumed, counts, costUsd, billed, earlierCostUsd, settlement }
    if (input.maxCostUsd !== undefined) {
      // Requests the batch does not answer (not recorded, failed, dropped) go synchronously at the full price
      const unanswered = input.captured.length - replays.size
      const followUps = (input.followUpUsd ?? 0) + unanswered * (input.batchRequestUsd ?? 0) / BATCH_PRICE_FACTOR
      if (costUsd === null) result.stopped = { reason: 'budget', message: 'Cannot enforce maxCost: no price data for the batch results; results kept, rerun without --max-cost to apply them' }
      else if (costUsd + followUps > input.maxCostUsd) {
        result.stopped = { reason: 'budget', message: `Batch cost $${costUsd.toFixed(2)} plus expected follow-ups $${followUps.toFixed(2)} exceed budget $${input.maxCostUsd.toFixed(2)}; results kept, rerun with a higher --max-cost (nothing is submitted again)` }
      }
    }
    // Counted by the run that proceeds with it: after a cap stop the rerun checks the same cost against its cap again
    if (result.stopped === undefined && state.batches.some(record => ended.has(record) && !record.counted)) {
      for (const record of state.batches) if (ended.has(record)) record.counted = true
      await writeBatchState(this.options.stateFile, state)
    }
    return result
  }

  /**
   * `cancel` cancels the recorded batches and waits until they ended; the record stays for the next `--batch` run.
   * `discard` also cancels and then removes the record. A record without a batch id is cancelled only with an explicit
   * `adopt` id (no guessing); without one, `discard` and `discard-pending` drop it and say the batch may still run.
   * `discard-pending` keeps the records with an id, so their paid results stay usable.
   */
  async cancel(mode: BatchCancelMode, timeoutMs: number, adopt?: string): Promise<string> {
    const state = await this.read()
    if (state === undefined) return 'No recorded batch'
    const started = this.options.clock.now()
    const messages: string[] = []
    const dropped = new Set<BatchRecord>()
    for (const record of state.batches) {
      // `discard-pending` never touches a batch whose id is recorded
      if (mode === 'discard-pending' && record.id !== null) continue
      if (record.id === null) {
        if (adopt !== undefined) await this.adopt(state, record, adopt)
        else if (mode === 'cancel') {
          throw new BatchStateError('BATCH_ADOPT_AMBIGUOUS', 'The id of a submitted batch was not recorded; find it in the workspace and rerun with --batch-adopt <id>, or use --batch-discard-pending', this.options.stateFile)
        } else {
          dropped.add(record)
          messages.push('A batch whose id was not recorded was dropped from the record; it may still be running and billing, check the batches of the workspace')
          continue
        }
      }
      const id = record.id
      if (id === null) continue
      let info = await this.transient(() => this.options.client.retrieve(id, this.options.signal))
      if (info.processing_status === 'in_progress') {
        info = await this.transient(() => this.options.client.cancel(id, this.options.signal))
        messages.push(`Cancel requested for batch ${id}`)
      }
      record.status = info.processing_status
      await writeBatchState(this.options.stateFile, state)
      if (await this.poll(state, record, started + timeoutMs) === undefined) throw new BatchStateError('BATCH_OPEN', `Batch ${id} is still canceling; rerun the command later`, this.options.stateFile)
      if (mode !== 'cancel') dropped.add(record)
    }
    if (mode === 'cancel') {
      messages.push('Batch ended; rerun with --batch to apply its finished results (the rest is translated synchronously) or use --batch-discard')
      return messages.join('; ')
    }
    state.batches = state.batches.filter(record => !dropped.has(record))
    if (state.batches.length === 0) {
      await removeBatchState(this.options.stateFile)
      messages.push('Batch record discarded')
    } else {
      await writeBatchState(this.options.stateFile, state)
      messages.push(`Kept ${state.batches.length} recorded batch(es) with an id; rerun with --batch to apply their results`)
    }
    return messages.join('; ')
  }

  private async submit(captured: readonly CapturedRequest[], betas: readonly string[]): Promise<BatchState> {
    const chunks = splitRequests(captured)
    const submittedAt = new Date(this.options.clock.now()).toISOString()
    const state: BatchState = {
      version: BATCH_STATE_VERSION,
      provider: 'anthropic',
      model: this.options.model,
      endpointHash: endpointHash(this.options.endpoint),
      batches: chunks.map(chunk => ({
        id: null,
        status: 'submitting',
        submittedAt,
        requests: chunk.map(request => ({ customId: request.customId, locale: request.locale, bodyHash: request.bodyHash, items: request.items })),
      })),
    }
    // Recorded before `create`: a crash after it never leads to a second submission
    await writeBatchState(this.options.stateFile, state)
    for (const [index, chunk] of chunks.entries()) {
      const record = state.batches[index]!
      throwIfExecutionStopped(this.options)
      let info: BatchInfo
      try {
        info = await waitForExecution(this.options.client.create(chunk.map(request => ({ custom_id: request.customId, params: request.params })), betas, this.options.signal), this.options)
      } catch (error) {
        if (notCreated(error)) {
          state.batches.splice(index)
          if (state.batches.length === 0) await removeBatchState(this.options.stateFile)
          else await writeBatchState(this.options.stateFile, state)
        }
        throw error
      }
      record.id = info.id
      record.status = info.processing_status
      await writeBatchState(this.options.stateFile, state)
      this.options.log(`Submitted batch ${info.id} with ${chunk.length} request(s)`)
    }
    return state
  }

  /** Finds the batch a crash left without an id: same request count, created in the window around submitting */
  private async adopt(state: BatchState, record: BatchRecord, adopt?: string): Promise<void> {
    const known = new Set(state.batches.map(entry => entry.id).filter(id => id !== null))
    let match: BatchInfo | undefined
    if (adopt !== undefined && !known.has(adopt)) {
      const info = await this.transient(() => this.options.client.retrieve(adopt, this.options.signal))
      if (total(info) !== record.requests.length) {
        throw new BatchStateError('BATCH_ADOPT_AMBIGUOUS', `Batch ${adopt} has ${total(info)} request(s), the record ${record.requests.length}`, this.options.stateFile)
      }
      match = info
    } else {
      const submittedAt = Date.parse(record.submittedAt)
      const matches: BatchInfo[] = []
      let afterId: string | undefined
      for (let page = 0; page < ADOPT_MAX_PAGES; page++) {
        const listed = await this.transient(() => this.options.client.list({ limit: 100, ...(afterId === undefined ? {} : { afterId }) }, this.options.signal))
        for (const info of listed.data) {
          const created = Date.parse(info.created_at)
          if (!known.has(info.id) && created >= submittedAt - ADOPT_BEFORE_MS && created <= submittedAt + ADOPT_AFTER_MS && total(info) === record.requests.length) matches.push(info)
        }
        const oldest = listed.data.at(-1)
        if (!listed.hasMore || listed.lastId === undefined || (oldest !== undefined && Date.parse(oldest.created_at) < submittedAt - ADOPT_BEFORE_MS)) break
        afterId = listed.lastId
      }
      if (matches.length === 0) {
        throw new BatchStateError('BATCH_ADOPT_AMBIGUOUS', 'The submitted batch was not found; check the batches of the workspace, then rerun with --batch-adopt <id>, or drop it with --batch-discard-pending', this.options.stateFile)
      }
      if (matches.length > 1) {
        throw new BatchStateError('BATCH_ADOPT_AMBIGUOUS', `Found several batches that may be the submitted one (${matches.map(info => info.id).join(', ')}); rerun with --batch-adopt <id>, or drop it with --batch-discard-pending`, this.options.stateFile)
      }
      match = matches[0]!
    }
    record.id = match.id
    record.status = match.processing_status
    await writeBatchState(this.options.stateFile, state)
    this.options.log(`Adopted batch ${match.id}`)
  }

  /** The ended batch, or undefined when it did not end before `deadline`; the record stays */
  private async poll(state: BatchState, record: BatchRecord, deadline: number): Promise<BatchInfo | undefined> {
    if (record.id === null) return undefined
    let delay = POLL_FIRST_MS
    for (;;) {
      throwIfExecutionStopped(this.options)
      const id = record.id
      const info = await this.transient(() => this.options.client.retrieve(id, this.options.signal))
      if (record.status !== info.processing_status) {
        record.status = info.processing_status
        await writeBatchState(this.options.stateFile, state)
      }
      const counts = info.request_counts
      const done = counts.succeeded + counts.errored + counts.canceled + counts.expired
      if (info.processing_status === 'ended') {
        this.options.log(`Batch ${record.id} ended: ${counts.succeeded} succeeded, ${counts.errored} errored, ${counts.expired} expired, ${counts.canceled} canceled`)
        return info
      }
      const minutes = Math.round((this.options.clock.now() - Date.parse(record.submittedAt)) / 60_000)
      this.options.log(`Batch ${record.id}: ${done}/${total(info)} done, ${counts.errored} errored, ${minutes} min`)
      if (this.options.clock.now() + delay > deadline) return undefined
      await waitForExecution(this.options.clock.sleep(delay, this.options), this.options)
      delay = Math.min(delay * POLL_GROWTH, POLL_MAX_MS)
    }
  }

  /** A read-only call that rides out short API or network outages during long polling */
  private async transient<T>(call: () => Promise<T>): Promise<T> {
    let delay = TRANSIENT_FIRST_MS
    for (let attempt = 0; ; attempt++) {
      throwIfExecutionStopped(this.options)
      try {
        return await waitForExecution(call(), this.options)
      } catch (error) {
        if (attempt >= TRANSIENT_RETRIES || !isTransientBatchError(error)) throw error
        throwIfExecutionStopped(this.options)
        this.options.log(`Batches API call failed (${error instanceof Error ? error.message : String(error)}); retrying in ${delay / 1_000}s`)
        await waitForExecution(this.options.clock.sleep(delay, this.options), this.options)
        delay *= 2
      }
    }
  }

  private price(line: BatchResultLine): number | null {
    if (line.result.type !== 'succeeded') return 0
    const usage = UsageSchema.safeParse(line.result.message.usage)
    return usage.success ? this.options.priceOf(usage.data) : null
  }
}
