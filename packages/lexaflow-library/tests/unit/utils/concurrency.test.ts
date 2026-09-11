import { describe, expect, it, vi } from 'vitest'
import { mapConcurrent } from '../../../src/utils/concurrency.js'

describe('mapConcurrent', () => {
  it('returns settled results in input order', async () => {
    const error = new Error('failed')
    const results = await mapConcurrent([1, 2, 3], 2, async (item) => {
      if (item === 2) throw error
      return item * 10
    })

    expect(results).toEqual([
      { status: 'fulfilled', value: 10 },
      { status: 'rejected', reason: error },
      { status: 'fulfilled', value: 30 },
    ])
  })

  it('refills an available slot while another item is slow', async () => {
    let releaseSlow: (() => void) | undefined
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const started: number[] = []
    const result = mapConcurrent([0, 1, 2], 2, async (item) => {
      started.push(item)
      if (item === 0) await slow
      return item
    })

    await vi.waitFor(() => expect(started).toEqual([0, 1, 2]))
    releaseSlow?.()
    await expect(result).resolves.toEqual([
      { status: 'fulfilled', value: 0 },
      { status: 'fulfilled', value: 1 },
      { status: 'fulfilled', value: 2 },
    ])
  })

  it('rejects invalid limits', async () => {
    await expect(mapConcurrent([1], 0, async (item) => item)).rejects.toThrow(
      'Concurrency limit must be a positive integer',
    )
  })

  it('does not start queued items after an error when requested', async () => {
    const started: number[] = []
    const error = new Error('stop')
    const results = await mapConcurrent([0, 1, 2], 1, async (item) => {
      started.push(item)
      if (item === 0) throw error
      return item
    }, { stopOnError: true })

    expect(started).toEqual([0])
    expect(results).toEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ])
  })
})
