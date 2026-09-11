import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withRetry } from '../../../src/utils/retry.js'

describe('withRetry', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('retries with exponential backoff', async () => {
    const error = new Error('temporary')
    const fn = vi.fn()
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error)
      .mockResolvedValue('ok')
    const waits: number[] = []
    const result = withRetry(fn, {
      retries: 3,
      shouldRetry: () => true,
      waitFor: () => undefined,
      onRetry: (_error, _attempt, waitMs) => waits.push(waitMs),
    })

    await vi.runAllTimersAsync()
    await expect(result).resolves.toBe('ok')
    expect(waits).toEqual([2_000, 4_000, 8_000])
    expect(fn).toHaveBeenCalledTimes(4)
  })

  it('honors a longer server-provided wait', async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue('ok')
    const onRetry = vi.fn()
    const result = withRetry(fn, {
      retries: 1,
      shouldRetry: () => true,
      waitFor: () => 5_000,
      onRetry,
    })

    await vi.advanceTimersByTimeAsync(4_999)
    expect(fn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toBe('ok')
    expect(onRetry).toHaveBeenCalledWith(expect.any(Error), 1, 5_000)
  })

  it('throws immediately when the error is not retryable', async () => {
    const error = new Error('fatal')
    const fn = vi.fn().mockRejectedValue(error)

    await expect(withRetry(fn, {
      retries: 3,
      shouldRetry: () => false,
      waitFor: () => undefined,
    })).rejects.toBe(error)
    expect(fn).toHaveBeenCalledOnce()
  })

  it('throws after retries are exhausted', async () => {
    const error = new Error('persistent')
    const fn = vi.fn().mockRejectedValue(error)
    const result = expect(withRetry(fn, {
      retries: 2,
      shouldRetry: () => true,
      waitFor: () => undefined,
    })).rejects.toBe(error)

    await vi.runAllTimersAsync()
    await result
    expect(fn).toHaveBeenCalledTimes(3)
  })
})
