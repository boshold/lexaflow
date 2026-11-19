import { z } from 'zod'
import type { BatchClient, BatchInfo, BatchRequestInput, BatchResultLine } from '../../../../src/adapters/ai/batch-client.js'

type Outcome = BatchResultLine['result']

const PayloadSchema = z.object({ messages: z.array(z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })) })
const ItemsSchema = z.object({ items: z.array(z.object({ id: z.string() })) })

/** Answer of the model for a captured request: every item id with a fixed translation */
export function answer(params: Record<string, unknown>, text = (id: string) => `Rendre le livre ${id}`, keep = (_id: string) => true): Record<string, unknown> {
  const prompt = PayloadSchema.parse(params).messages.flatMap(message => message.content).map(part => part.text ?? '').join('')
  const ids = ItemsSchema.parse(JSON.parse(prompt)).items.map(item => item.id).filter(keep)
  return {
    id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5',
    content: [{ type: 'text', text: JSON.stringify({ items: ids.map(id => ({ id, text: text(id) })) }) }],
    stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 1000, output_tokens: 100 },
  }
}

interface FakeBatch {
  info: BatchInfo
  requests: BatchRequestInput[]
  polls: number
  canceled: boolean
}

/** In-memory Message Batches API */
export class FakeBatches implements BatchClient {
  readonly batches = new Map<string, FakeBatch>()
  readonly calls: string[] = []
  createdAt = '2026-11-19T10:00:00.000Z'
  /** Retrieves that still report `in_progress` */
  pollsBeforeEnd = 1
  outcome: (request: BatchRequestInput, index: number) => Outcome = request => ({ type: 'succeeded', message: answer(request.params) })
  /** Runs after the batch exists, before `create` answers: throw to lose the answer */
  afterCreate?: (id: string) => void
  extraLines: BatchResultLine[] = []

  async create(requests: readonly BatchRequestInput[]): Promise<BatchInfo> {
    this.calls.push('create')
    const id = `msgbatch_${this.batches.size + 1}`
    const info: BatchInfo = { id, processing_status: 'in_progress', created_at: this.createdAt,
      request_counts: { processing: requests.length, succeeded: 0, errored: 0, canceled: 0, expired: 0 } }
    this.batches.set(id, { info, requests: [...requests], polls: this.pollsBeforeEnd, canceled: false })
    this.afterCreate?.(id)
    return info
  }

  async retrieve(id: string): Promise<BatchInfo> {
    this.calls.push(`retrieve ${id}`)
    const batch = this.require(id)
    if (batch.polls > 0) {
      batch.polls--
      return batch.info
    }
    return this.end(batch)
  }

  async list(): Promise<{ data: BatchInfo[]; hasMore: boolean }> {
    this.calls.push('list')
    return { data: [...this.batches.values()].map(batch => batch.info).reverse(), hasMore: false }
  }

  async cancel(id: string): Promise<BatchInfo> {
    this.calls.push(`cancel ${id}`)
    const batch = this.require(id)
    batch.canceled = true
    batch.info = { ...batch.info, processing_status: 'canceling' }
    return batch.info
  }

  async results(info: Pick<BatchInfo, 'id' | 'results_url'>): Promise<BatchResultLine[]> {
    this.calls.push(`results ${info.id}`)
    if (info.results_url !== `https://api.anthropic.com/v1/messages/batches/${info.id}/results`) throw new Error(`results without results_url for ${info.id}`)
    const batch = this.require(info.id)
    return [...this.lines(batch), ...this.extraLines]
  }

  private lines(batch: FakeBatch): BatchResultLine[] {
    return batch.requests.map((request, index) => ({ custom_id: request.custom_id, result: batch.canceled ? { type: 'canceled' } : this.outcome(request, index) }))
  }

  private end(batch: FakeBatch): BatchInfo {
    const counts = { processing: 0, succeeded: 0, errored: 0, canceled: 0, expired: 0 }
    for (const line of this.lines(batch)) counts[line.result.type]++
    batch.info = { ...batch.info, processing_status: 'ended', request_counts: counts, ended_at: this.createdAt,
      results_url: `https://api.anthropic.com/v1/messages/batches/${batch.info.id}/results` }
    return batch.info
  }

  private require(id: string): FakeBatch {
    const batch = this.batches.get(id)
    if (!batch) throw new Error(`unknown batch ${id}`)
    return batch
  }
}
