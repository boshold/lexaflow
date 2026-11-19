import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'

/** Version of the state file layout */
export const BATCH_STATE_VERSION = 1

const BatchRequestRecordSchema = z.object({
  customId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  locale: z.string(),
  bodyHash: z.string(),
  /** Hashes of the item ids the request translates (no ids, no text): rebuilds it after a partial commit */
  items: z.array(z.string().regex(/^[0-9a-f]{16}$/)).min(1),
})

const BatchRecordSchema = z.object({
  /** null between the write before `create` and the write of its answer */
  id: z.string().nullable(),
  status: z.enum(['submitting', 'in_progress', 'canceling', 'ended']),
  submittedAt: z.string(),
  requests: z.array(BatchRequestRecordSchema).min(1),
  /** Its cost was reported by a run; a later run does not count it again */
  counted: z.boolean().optional(),
})

/** Ids and hashes only: no API key, no source text */
export const BatchStateSchema = z.object({
  version: z.literal(BATCH_STATE_VERSION),
  provider: z.literal('anthropic'),
  model: z.string(),
  endpointHash: z.string(),
  batches: z.array(BatchRecordSchema),
})

export type BatchState = z.infer<typeof BatchStateSchema>
export type BatchRecord = z.infer<typeof BatchRecordSchema>

export type BatchStateErrorCode = 'BATCH_OPEN' | 'BATCH_STATE_INVALID' | 'BATCH_STATE_MISMATCH' | 'BATCH_ADOPT_AMBIGUOUS' | 'BATCH_UNSUPPORTED' | 'BATCH_RESULTS_EXPIRED'

export class BatchStateError extends Error {
  constructor(readonly code: BatchStateErrorCode, message: string, readonly file?: string) {
    super(message)
    this.name = 'BatchStateError'
  }
}

/** Next to the lock file; git-ignore it */
export function batchStatePath(lockFile: string): string {
  return join(dirname(lockFile), '.lexaflow-batch.json')
}

export async function readBatchState(file: string): Promise<BatchState | undefined> {
  let text: string
  try { text = await readFile(file, 'utf8') }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
  let json: unknown
  try { json = JSON.parse(text) }
  catch { throw new BatchStateError('BATCH_STATE_INVALID', 'Batch state file is not valid JSON', file) }
  const parsed = BatchStateSchema.safeParse(json)
  if (!parsed.success) throw new BatchStateError('BATCH_STATE_INVALID', 'Batch state file has an unknown layout', file)
  return parsed.data
}

/** Atomic: a crash leaves the previous or the new state, never a partial file */
export async function writeBatchState(file: string, state: BatchState): Promise<void> {
  const parsed = BatchStateSchema.parse(state)
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}

export async function removeBatchState(file: string): Promise<void> {
  await rm(file, { force: true })
}
