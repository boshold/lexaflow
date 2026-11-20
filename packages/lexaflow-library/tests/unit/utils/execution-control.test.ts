import { getEventListeners } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { abortableDelay, createExecutionControl, drainExecutionCleanup, ExecutionCleanupError, executionShutdownDeadline, ExecutionStoppedError, resumeExecutionAfterCleanup, trackExecutionCleanup, waitForExecution } from '../../../src/core/execution-control.js'
import { UsageError } from '../../../src/core/errors.js'
import { withRetry } from '../../../src/utils/retry.js'
import { createSemaphore, mapConcurrent } from '../../../src/utils/concurrency.js'
import { createRateLimiter } from '../../../src/adapters/ai/rate-limit.js'

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0) })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('execution control lifecycle', () => {
  it('retains child resource cleanup after logical cancellation without blocking internal waits', async () => {
    const caller = new AbortController()
    const parent = createExecutionControl({ signal: caller.signal, shutdownTimeoutMs: 100 })
    const child = createExecutionControl(parent)
    const native = Promise.withResolvers<void>()
    trackExecutionCleanup(native.promise, child)
    const waiting = expect(child.wait(native.promise)).rejects.toMatchObject({ code: 'CANCELLED' })
    let drained = false
    try {
      caller.abort()
      await waiting
      const drain = drainExecutionCleanup(parent).then(() => { drained = true })
      await vi.advanceTimersByTimeAsync(75)
      expect(drained).toBe(false)
      native.resolve()
      await drain
      expect(drained).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally { native.resolve(); child.dispose(); parent.dispose() }
  })

  it('isolates sibling operations while their parent retains all owned cleanup', async () => {
    const caller = createExecutionControl({ shutdownTimeoutMs: 100 })
    const first = createExecutionControl(caller)
    const second = createExecutionControl(caller)
    const native = Promise.withResolvers<void>()
    trackExecutionCleanup(native.promise, first)
    let parentDrained = false
    try {
      await drainExecutionCleanup(second)
      const drain = drainExecutionCleanup(caller).then(() => { parentDrained = true })
      await vi.advanceTimersByTimeAsync(50)
      expect(parentDrained).toBe(false)
      native.resolve()
      await drain
    } finally { native.resolve(); first.dispose(); second.dispose(); caller.dispose() }
  })

  it('isolates operations sharing an external caller signal', async () => {
    const caller = new AbortController()
    const first = createExecutionControl({ signal: caller.signal })
    const second = createExecutionControl({ signal: caller.signal })
    const native = Promise.withResolvers<void>()
    trackExecutionCleanup(native.promise, first)
    try {
      caller.abort()
      await drainExecutionCleanup(second)
      expect(vi.getTimerCount()).toBe(0)
    } finally { native.resolve(); first.dispose(); second.dispose() }
  })

  it('removes settled resources and does not retain them into another cycle', async () => {
    const control = createExecutionControl({ shutdownTimeoutMs: 100 })
    const failed = Promise.reject(new ExecutionStoppedError('CANCELLED'))
    try {
      await expect(trackExecutionCleanup(failed, control)).rejects.toMatchObject({ code: 'CANCELLED' })
      await drainExecutionCleanup(control)
      await vi.advanceTimersByTimeAsync(200)
      await drainExecutionCleanup(control)
      expect(vi.getTimerCount()).toBe(0)
    } finally { control.dispose() }
  })

  it('rejects a noncooperative cleanup at the original shared shutdown deadline', async () => {
    const caller = new AbortController()
    const parent = createExecutionControl({ signal: caller.signal, shutdownTimeoutMs: 100 })
    const child = createExecutionControl(parent)
    const native = Promise.withResolvers<void>()
    trackExecutionCleanup(native.promise, child)
    try {
      caller.abort()
      await vi.advanceTimersByTimeAsync(75)
      const drains = [parent, child].map(control => expect(drainExecutionCleanup(control)).rejects.toBeInstanceOf(ExecutionCleanupError))
      await vi.advanceTimersByTimeAsync(24)
      expect(executionShutdownDeadline(parent)).toBe(100)
      await vi.advanceTimersByTimeAsync(1)
      await Promise.all(drains)
      expect(vi.getTimerCount()).toBe(0)
    } finally { native.resolve(); child.dispose(); parent.dispose() }
  })

  it('shares one shutdown interval across normal failure cleanup stages', async () => {
    const control = createExecutionControl({ shutdownTimeoutMs: 100 })
    try {
      expect(executionShutdownDeadline(control)).toBe(100)
      await vi.advanceTimersByTimeAsync(75)
      expect(executionShutdownDeadline(control)).toBe(100)
      resumeExecutionAfterCleanup(control)
      expect(executionShutdownDeadline(control)).toBe(175)
    } finally { control.dispose() }
  })

  it('cannot resume cleanup or extend the first cancellation deadline', async () => {
    const caller = new AbortController()
    const control = createExecutionControl({ signal: caller.signal, shutdownTimeoutMs: 100 })
    try {
      caller.abort()
      expect(executionShutdownDeadline(control)).toBe(100)
      await vi.advanceTimersByTimeAsync(75)
      expect(executionShutdownDeadline(control)).toBe(100)
      expect(() => resumeExecutionAfterCleanup(control)).toThrow(ExecutionStoppedError)
    } finally { control.dispose() }
  })

  it('retains the original deadline when the caller mutates its options', async () => {
    const options = { deadlineAt: 100 }
    const control = createExecutionControl(options)
    const held = Promise.withResolvers<void>()
    const result = control.wait(held.promise).then(() => 'completed', (error: unknown) => error instanceof ExecutionStoppedError ? error.code : 'unexpected')
    try {
      options.deadlineAt = 1000
      await vi.advanceTimersByTimeAsync(100)
      expect(control.signal.aborted).toBe(true)
      await expect(result).resolves.toBe('DEADLINE_EXCEEDED')
      expect(control.deadlineAt).toBe(100)
    } finally { control.dispose(); held.resolve() }
  })

  it('removes the original signal listener when the caller replaces its option field', () => {
    const original = new AbortController()
    const replacement = new AbortController()
    const options = { signal: original.signal }
    const control = createExecutionControl(options)
    options.signal = replacement.signal
    control.dispose()
    expect(getEventListeners(original.signal, 'abort')).toHaveLength(0)
    original.abort()
    expect(control.signal.aborted).toBe(false)
    expect(getEventListeners(replacement.signal, 'abort')).toHaveLength(0)
  })

  it('refuses pre-aborted control without exposing the caller reason', () => {
    const caller = new AbortController()
    caller.abort(new Error('private caller context'))
    const control = createExecutionControl({ signal: caller.signal, deadlineAt: 5_000 })
    try {
      expect(control.signal.aborted).toBe(true)
      expect(() => control.throwIfStopped()).toThrow(ExecutionStoppedError)
      expect(control.signal.reason).toMatchObject({ code: 'CANCELLED', message: 'Execution cancelled' })
      expect(vi.getTimerCount()).toBe(0)
    } finally { control.dispose() }
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('rejects nonfinite deadline %s', deadlineAt => {
    expect(() => createExecutionControl({ deadlineAt })).toThrow(UsageError)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY])('rejects invalid shutdown bound %s', shutdownTimeoutMs => {
    expect(() => createExecutionControl({ shutdownTimeoutMs })).toThrow(UsageError)
  })

  it('removes deadline timers and caller/wait listeners after success and repeated dispose', async () => {
    const caller = new AbortController()
    const control = createExecutionControl({ signal: caller.signal, deadlineAt: 5_000 })
    expect(control.shutdownTimeoutMs).toBe(10_000)
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(1)
    await expect(control.wait(Promise.resolve('completed'))).resolves.toBe('completed')
    expect(getEventListeners(control.signal, 'abort')).toHaveLength(0)
    control.dispose()
    control.dispose()
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('interrupts a held promise at the original deadline and cleans rejection listeners', async () => {
    const caller = new AbortController()
    const control = createExecutionControl({ signal: caller.signal, deadlineAt: 100 })
    const held = Promise.withResolvers<void>()
    const rejected = expect(control.wait(held.promise)).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' })
    await vi.advanceTimersByTimeAsync(99)
    expect(control.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await rejected
    expect(control.deadlineAt).toBe(100)
    expect(getEventListeners(control.signal, 'abort')).toHaveLength(0)
    control.dispose()
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    held.resolve()
  })

  it('does not truncate a deadline beyond the timer integer limit', async () => {
    const control = createExecutionControl({ deadlineAt: 3_000_000_000 })
    try {
      await vi.advanceTimersByTimeAsync(2_147_483_647)
      expect(control.signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(3_000_000_000 - 2_147_483_647)
      expect(control.signal.reason).toMatchObject({ code: 'DEADLINE_EXCEEDED' })
    } finally { control.dispose() }
  })

  it('removes a cancelled delay timer and settles a held execution wrapper', async () => {
    const caller = new AbortController()
    const held = Promise.withResolvers<void>()
    const delay = expect(abortableDelay(60_000, { signal: caller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    const waiting = expect(waitForExecution(held.promise, { signal: caller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    caller.abort()
    await Promise.all([delay, waiting])
    expect(vi.getTimerCount()).toBe(0)
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
    held.resolve()
  })
})

describe('controlled utility scheduling', () => {
  it('cancels a retry backoff without starting another attempt', async () => {
    const caller = new AbortController()
    const retrying = Promise.withResolvers<void>()
    const run = vi.fn(async () => { throw new Error('transient') })
    const failed = expect(withRetry(run, { signal: caller.signal, retries: 3, shouldRetry: () => true, waitFor: () => 60_000,
      onRetry() { retrying.resolve() },
    })).rejects.toMatchObject({ code: 'CANCELLED' })
    await retrying.promise
    await vi.advanceTimersByTimeAsync(0)
    caller.abort()
    await failed
    expect(run).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
  })

  it('interrupts an onRetry callback that never settles', async () => {
    const caller = new AbortController()
    const retrying = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const run = vi.fn(async () => { throw new Error('transient') })
    const failed = expect(withRetry(run, { signal: caller.signal, retries: 3, shouldRetry: () => true, waitFor: () => undefined,
      onRetry() { retrying.resolve(); return held.promise },
    })).rejects.toMatchObject({ code: 'CANCELLED' })
    await retrying.promise
    caller.abort()
    await failed
    expect(run).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    held.resolve()
  })

  it('retains one absolute deadline across retry backoff and the next held attempt', async () => {
    const held = Promise.withResolvers<string>()
    const run = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('transient')).mockImplementation(() => held.promise)
    const failed = expect(withRetry(run, { deadlineAt: 2_500, retries: 3, shouldRetry: () => true, waitFor: () => undefined, random: () => 0 })).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(run).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(500)
    await failed
    expect(run).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
    held.resolve('late')
  })

  it('removes a cancelled semaphore waiter without executing it or leaking the slot', async () => {
    const semaphore = createSemaphore(1)
    const caller = new AbortController()
    const held = Promise.withResolvers<string>()
    const first = semaphore.run(() => held.promise)
    const cancelledTask = vi.fn(async () => 'must not run')
    const failed = expect(semaphore.run(cancelledTask, { signal: caller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    const laterTask = vi.fn(async () => 'next')
    const later = semaphore.run(laterTask)
    caller.abort()
    await failed
    expect(cancelledTask).not.toHaveBeenCalled()
    expect(laterTask).not.toHaveBeenCalled()
    held.resolve('first')
    await expect(first).resolves.toBe('first')
    await expect(later).resolves.toBe('next')
    await expect(semaphore.run(async () => 'independent')).resolves.toBe('independent')
    expect(cancelledTask).not.toHaveBeenCalled()
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
  })

  it('stops concurrent mapping while an active callback is held and leaves later items unsent', async () => {
    const caller = new AbortController()
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<number>()
    const run = vi.fn(async () => { started.resolve(); return held.promise })
    const failed = expect(mapConcurrent([0, 1, 2], 1, run, { signal: caller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    await started.promise
    caller.abort()
    await failed
    expect(run).toHaveBeenCalledOnce()
    held.resolve(0)
    await expect(mapConcurrent([3], 1, async value => value)).resolves.toEqual([{ status: 'fulfilled', value: 3 }])
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
  })

  it('cancels active and queued limiter waits without reserving requests or tokens', async () => {
    const waiting = Promise.withResolvers<void>()
    const onWait = vi.fn(() => waiting.resolve())
    const limiter = createRateLimiter({ rpm: 10, tpm: 100 }, undefined, onWait)
    await limiter.acquireTracked(80)
    const active = new AbortController()
    const queued = new AbortController()
    const activeFailure = expect(limiter.acquireTracked(30, { signal: active.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    await waiting.promise
    const queuedFailure = expect(limiter.acquireTracked(30, { signal: queued.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    queued.abort()
    await queuedFailure
    active.abort()
    await activeFailure
    expect(limiter.requestsToday).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    await expect(limiter.acquireTracked(20)).resolves.toHaveProperty('id')
    expect(limiter.requestsToday).toBe(2)
    expect(onWait).toHaveBeenCalledOnce()
    expect(getEventListeners(active.signal, 'abort')).toHaveLength(0)
    expect(getEventListeners(queued.signal, 'abort')).toHaveLength(0)
  })
})
