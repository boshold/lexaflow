import { z } from 'zod'

export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1'
const ANTHROPIC_VERSION = '2023-06-01'

export const BatchInfoSchema = z.object({
  id: z.string(),
  processing_status: z.enum(['in_progress', 'canceling', 'ended']),
  request_counts: z.object({
    processing: z.number().int().nonnegative(),
    succeeded: z.number().int().nonnegative(),
    errored: z.number().int().nonnegative(),
    canceled: z.number().int().nonnegative(),
    expired: z.number().int().nonnegative(),
  }),
  created_at: z.string(),
  ended_at: z.string().nullable().optional(),
  expires_at: z.string().nullable().optional(),
  cancel_initiated_at: z.string().nullable().optional(),
  results_url: z.string().nullable().optional(),
})

export type BatchInfo = z.infer<typeof BatchInfoSchema>

const BatchListSchema = z.object({
  data: z.array(BatchInfoSchema),
  has_more: z.boolean(),
  last_id: z.string().nullable().optional(),
})

const MessageSchema = z.record(z.string(), z.unknown())

export const BatchResultLineSchema = z.object({
  custom_id: z.string(),
  result: z.discriminatedUnion('type', [
    z.object({ type: z.literal('succeeded'), message: MessageSchema }),
    z.object({ type: z.literal('errored'), error: z.looseObject({}).optional() }),
    z.object({ type: z.literal('canceled') }),
    z.object({ type: z.literal('expired') }),
  ]),
})

export type BatchResultLine = z.infer<typeof BatchResultLineSchema>

export interface BatchRequestInput {
  custom_id: string
  params: Record<string, unknown>
}

/** The calls of the Message Batches API that lexaflow uses; tests pass a fake */
export interface BatchClient {
  create(requests: readonly BatchRequestInput[], betas: readonly string[], signal?: AbortSignal): Promise<BatchInfo>
  retrieve(id: string, signal?: AbortSignal): Promise<BatchInfo>
  list(page: { afterId?: string; limit: number }, signal?: AbortSignal): Promise<{ data: BatchInfo[]; hasMore: boolean; lastId?: string }>
  cancel(id: string, signal?: AbortSignal): Promise<BatchInfo>
  /** From the batch's `results_url`, which the API sets once the batch ended */
  results(batch: Pick<BatchInfo, 'id' | 'results_url'>, signal?: AbortSignal): Promise<BatchResultLine[]>
}

export class BatchApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'BatchApiError'
  }
}

export interface FetchBatchClientOptions {
  apiKey: string
  baseURL?: string
  fetch?: typeof fetch
}

export function createFetchBatchClient(options: FetchBatchClientOptions): BatchClient {
  const base = (options.baseURL ?? ANTHROPIC_BASE_URL).replace(/\/+$/, '')
  const send = options.fetch ?? fetch
  const headers = (betas: readonly string[] = []): Record<string, string> => ({
    'x-api-key': options.apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
    'content-type': 'application/json',
    ...(betas.length ? { 'anthropic-beta': betas.join(',') } : {}),
  })
  async function call(path: string, init: { method: string; body?: string; betas?: readonly string[]; signal?: AbortSignal }): Promise<Response> {
    const response = await send(path.startsWith('https://') ? path : `${base}${path}`, { method: init.method, headers: headers(init.betas), body: init.body, signal: init.signal,
      // Node's fetch keeps x-api-key on a cross-origin redirect; the API does not redirect these calls
      redirect: 'error' })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new BatchApiError(response.status, `Message Batches API ${init.method} ${path} failed with ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`)
    }
    return response
  }
  const info = async (response: Response) => BatchInfoSchema.parse(await response.json())
  return {
    create: async (requests, betas, signal) => info(await call('/messages/batches', { method: 'POST', body: JSON.stringify({ requests }), betas, signal })),
    retrieve: async (id, signal) => info(await call(`/messages/batches/${encodeURIComponent(id)}`, { method: 'GET', signal })),
    cancel: async (id, signal) => info(await call(`/messages/batches/${encodeURIComponent(id)}/cancel`, { method: 'POST', signal })),
    list: async (page, signal) => {
      const query = new URLSearchParams({ limit: String(page.limit), ...(page.afterId === undefined ? {} : { after_id: page.afterId }) })
      const parsed = BatchListSchema.parse(await (await call(`/messages/batches?${query}`, { method: 'GET', signal })).json())
      return { data: parsed.data, hasMore: parsed.has_more, ...(parsed.last_id == null ? {} : { lastId: parsed.last_id }) }
    },
    results: async (batch, signal) => {
      const fallback = `/messages/batches/${encodeURIComponent(batch.id)}/results`
      // The API key goes only to the configured API origin
      const url = batch.results_url && sameOrigin(batch.results_url, base) ? batch.results_url : fallback
      const text = await (await call(url, { method: 'GET', signal })).text()
      return parseResultLines(text)
    },
  }
}

function sameOrigin(url: string, base: string): boolean {
  try { return new URL(url).protocol === 'https:' && new URL(url).origin === new URL(base).origin }
  catch { return false }
}

/** JSONL; a line that does not parse is skipped (its request then goes the synchronous way) */
export function parseResultLines(text: string): BatchResultLine[] {
  const lines: BatchResultLine[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let json: unknown
    try { json = JSON.parse(line) }
    catch { continue }
    const parsed = BatchResultLineSchema.safeParse(json)
    if (parsed.success) lines.push(parsed.data)
  }
  return lines
}
