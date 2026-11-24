import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { batchStatePath, readBatchState, removeBatchState, writeBatchState } from '../../../src/core/batch-state.js'
import type { BatchState } from '../../../src/core/batch-state.js'

const submittingBatch = {
  id: null,
  status: 'submitting',
  submittedAt: '2026-11-01T00:00:00Z',
  requests: [{ customId: 'de_01', locale: 'de', bodyHash: 'body-hash', items: ['0123456789abcdef'] }],
} satisfies BatchState['batches'][number]

const state = {
  version: 1,
  provider: 'anthropic',
  model: 'fixture-model',
  endpointHash: 'endpoint-hash',
  batches: [submittingBatch],
} satisfies BatchState

describe('batch state files', () => {
  let directory: string
  let file: string

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lexaflow-batch-state-'))
    file = batchStatePath(join(directory, 'state', 'locks', 'lexaflow.lock'))
  })

  afterEach(async () => {
    await rm(directory, { force: true, recursive: true })
  })

  it('persists and replaces state next to the lock, then removes it idempotently', async () => {
    expect(file).toBe(join(directory, 'state', 'locks', '.lexaflow-batch.json'))
    expect(await readBatchState(file)).toBeUndefined()
    const stateWithExtraData = { ...state, untrustedText: 'private text' }
    await writeBatchState(file, stateWithExtraData)
    expect(await readBatchState(file)).toEqual(state)
    expect(await readFile(file, 'utf8')).not.toContain('private text')

    const updated = { ...state, batches: [{ ...submittingBatch, id: 'batch-1', status: 'in_progress' }] } satisfies BatchState
    await writeBatchState(file, updated)
    expect(await readBatchState(file)).toEqual(updated)
    expect(await readdir(join(directory, 'state', 'locks'))).toEqual(['.lexaflow-batch.json'])
    await removeBatchState(file)
    expect(await readBatchState(file)).toBeUndefined()
    await expect(removeBatchState(file)).resolves.toBeUndefined()
  })

  it.each([
    ['{', 'Batch state file is not valid JSON'],
    [JSON.stringify({ ...state, version: 0 }), 'Batch state file has an unknown layout'],
    [JSON.stringify({ ...state, provider: 'other-provider' }), 'Batch state file has an unknown layout'],
  ])('rejects an invalid persisted batch receipt', async (content, message) => {
    const invalidFile = join(directory, 'batch.json')
    await writeFile(invalidFile, content)
    await expect(readBatchState(invalidFile)).rejects.toMatchObject({
      name: 'BatchStateError', code: 'BATCH_STATE_INVALID', message, file: invalidFile,
    })
    expect(await readFile(invalidFile, 'utf8')).toBe(content)
  })

  it.each([
    { customId: '' }, { customId: 'a'.repeat(65) }, { customId: '/valid-id' }, { customId: 'valid-id/' },
    { items: [] }, { items: ['g0123456789abcdef'] }, { items: ['0123456789abcdefg'] },
  ])('rejects malformed request coordinates without overwriting the last receipt (%j)', async requestOverride => {
    await writeBatchState(file, state)
    const original = await readFile(file, 'utf8')
    const invalid = {
      ...state,
      batches: [{ ...submittingBatch, requests: submittingBatch.requests.map(request => ({ ...request, ...requestOverride })) }],
    }
    await expect(writeBatchState(file, invalid)).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe(original)
  })

  it('round-trips a receipt containing multiple requests and item hashes', async () => {
    const submitted = {
      ...state,
      batches: [{
        ...submittingBatch, status: 'ended', id: 'batch-1', counted: true,
        requests: [
          { customId: 'a', locale: 'de', bodyHash: 'de-body', items: ['0123456789abcdef', 'fedcba9876543210'] },
          { customId: 'b'.repeat(64), locale: 'fr', bodyHash: 'fr-body', items: ['0011223344556677'] },
        ],
      }],
    } satisfies BatchState
    await writeBatchState(file, submitted)
    expect(await readBatchState(file)).toEqual(submitted)
  })

  it('propagates filesystem failures when a path component is a regular file', async () => {
    const parent = join(directory, 'regular-file')
    await writeFile(parent, 'keep me')
    await expect(readBatchState(join(parent, 'batch.json'))).rejects.toMatchObject({ code: 'ENOTDIR' })
    expect(await readFile(parent, 'utf8')).toBe('keep me')
  })
})
