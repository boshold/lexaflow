import { afterEach, describe, expect, it, vi } from 'vitest'
import { QuotaExhaustedError } from '../../../../src/adapters/ai/errors.js'
import { createRateLimiter } from '../../../../src/adapters/ai/rate-limit.js'

afterEach(() => vi.useRealTimers())

describe('createRateLimiter', () => {
  it.each(['acquire', 'acquireTracked'] as const)('refunds a reservation when cancellation wins %s delivery', async method => {
    const limiter = createRateLimiter({ rpm: 1, tpm: 100, rpd: 1 })
    const controller = new AbortController()
    const cancelled = expect(limiter[method](10, { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    queueMicrotask(() => controller.abort())
    await cancelled
    expect(limiter.requestsToday).toBe(0)
    const next = await limiter.acquireTracked(100)
    expect(limiter.requestsToday).toBe(1)
    limiter.record(100, next)
    controller.abort()
    expect(limiter.requestsToday).toBe(1)
  })

  it('keeps later requests behind an earlier active wait when a queued request is cancelled', async () => {
    let now = 0
    const waiting = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const sleep = vi.fn(async () => { entered.resolve(); await waiting.promise })
    const limiter = createRateLimiter({ rpm: 10, tpm: 100 }, { now: () => now, sleep })
    limiter.onRateLimited(100)
    const first = limiter.acquireTracked(10)
    await entered.promise
    const controller = new AbortController()
    const cancelled = expect(limiter.acquireTracked(10, { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    controller.abort()
    await cancelled
    const later = limiter.acquireTracked(10)
    await Promise.resolve()
    await Promise.resolve()
    expect(sleep).toHaveBeenCalledOnce()
    now = 100
    waiting.resolve()
    const [firstTicket, laterTicket] = await Promise.all([first, later])
    expect(firstTicket.id).toBeLessThan(laterTicket.id)
    expect(limiter.requestsToday).toBe(2)
    limiter.release(firstTicket)
    limiter.release(laterTicket)
    expect(limiter.requestsToday).toBe(0)
  })

  it('releases an unsent reservation once without refunding a dispatched request', async () => {
    const limiter = createRateLimiter({ rpm: 1, tpm: 1, rpd: 1 })
    const first = await limiter.acquireTracked(1)
    limiter.release(first)
    expect(limiter.requestsToday).toBe(0)
    const next = await limiter.acquireTracked(1)
    limiter.release(first)
    expect(limiter.requestsToday).toBe(1)
    limiter.record(1, next)
    limiter.release(next)
    expect(limiter.requestsToday).toBe(1)
  })

  it('refunds an unsent reservation after its minute window without refunding another day', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const limiter = createRateLimiter({ rpm: 1, tpm: 1 })
    const old = await limiter.acquireTracked(1)
    vi.setSystemTime(60_001)
    const current = await limiter.acquireTracked(1)
    expect(limiter.requestsToday).toBe(2)
    limiter.release(old)
    expect(limiter.requestsToday).toBe(1)
    vi.setSystemTime(86_400_001)
    const tomorrow = await limiter.acquireTracked(1)
    limiter.release(current)
    expect(limiter.requestsToday).toBe(1)
    limiter.release(tomorrow)
    expect(limiter.requestsToday).toBe(0)
  })

  it('waits for an RPM slot', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const limiter = createRateLimiter({ rpm: 1, tpm: 100 })
    await limiter.acquire(1)
    const second = limiter.acquire(1)
    let acquired = false
    void second.then(() => { acquired = true })

    await vi.advanceTimersByTimeAsync(59_999)
    expect(acquired).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await second
    expect(acquired).toBe(true)
  })

  it('reports each client-side wait duration', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const onWait = vi.fn()
    const limiter = createRateLimiter({ rpm: 1, tpm: 100 }, undefined, onWait)
    await limiter.acquire(1)
    const second = limiter.acquire(1)

    await vi.advanceTimersByTimeAsync(60_000)
    await second
    expect(onWait).toHaveBeenCalledExactlyOnceWith(60_000)
  })

  it('waits for a TPM slot using recorded usage', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const limiter = createRateLimiter({ rpm: 10, tpm: 10 })
    await limiter.acquire(8)
    limiter.record(8)
    const second = limiter.acquire(3)
    let acquired = false
    void second.then(() => { acquired = true })

    await vi.advanceTimersByTimeAsync(59_999)
    expect(acquired).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await second
    expect(acquired).toBe(true)
  })

  it('blocks new requests for a server wait', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const limiter = createRateLimiter({ rpm: 10, tpm: 100 })
    limiter.onRateLimited(5_000)
    const pending = limiter.acquire(1)

    await vi.advanceTimersByTimeAsync(4_999)
    expect(limiter.requestsToday).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(limiter.requestsToday).toBe(1)
  })

  it('throws instead of waiting when explicit RPD is exhausted', async () => {
    const limiter = createRateLimiter({ rpm: 10, tpm: 100, rpd: 1 })
    await limiter.acquire(1)
    await expect(limiter.acquire(1)).rejects.toMatchObject<Partial<QuotaExhaustedError>>({
      name: 'QuotaExhaustedError',
      kind: 'rpd',
    })
    expect(limiter.requestsToday).toBe(1)
  })

  it('serializes concurrent acquisition against RPM', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const limiter = createRateLimiter({ rpm: 1, tpm: 100 })
    const acquisitions = [limiter.acquire(1), limiter.acquire(1)]
    await vi.advanceTimersByTimeAsync(0)
    expect(limiter.requestsToday).toBe(1)

    await vi.advanceTimersByTimeAsync(60_000)
    await Promise.all(acquisitions)
    expect(limiter.requestsToday).toBe(2)
  })

  it('records out-of-order responses against their acquisition timestamps', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const limiter = createRateLimiter({ rpm: 10, tpm: 100 })
    const first = await limiter.acquireTracked(40)
    await vi.advanceTimersByTimeAsync(1_000)
    const second = await limiter.acquireTracked(40)
    limiter.record(80, second)
    limiter.record(10, first)

    await vi.advanceTimersByTimeAsync(59_000)
    const third = limiter.acquireTracked(21)
    let acquired = false
    void third.then(() => { acquired = true })
    await vi.advanceTimersByTimeAsync(999)
    expect(acquired).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await third
    expect(acquired).toBe(true)
  })
})
