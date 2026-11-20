import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

async function loadCopies() {
  const first = await import('../../../src/core/execution-control.js')
  vi.resetModules()
  const second = await import('../../../src/core/execution-control.js')
  return { first, second }
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0) })
afterEach(() => { vi.useRealTimers(); vi.resetModules() })

describe('execution control across module copies', () => {
  it('retains foreign child cleanup in its parent after logical cancellation', async () => {
    const { first, second } = await loadCopies()
    const caller = new AbortController()
    const parent = first.createExecutionControl({ signal: caller.signal, shutdownTimeoutMs: 100 })
    const child = second.createExecutionControl({ signal: parent.signal, shutdownTimeoutMs: 100 })
    const native = Promise.withResolvers<void>()
    second.trackExecutionCleanup(native.promise, child)
    let drained = false
    try {
      caller.abort()
      const drain = first.drainExecutionCleanup(parent).then(() => { drained = true })
      await vi.advanceTimersByTimeAsync(40)
      expect(drained).toBe(false)
      native.resolve()
      await drain
      expect(drained).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally { native.resolve(); child.dispose(); parent.dispose() }
  })

  it('inherits the parent allowance and never enlarges it with a child override', async () => {
    const { first, second } = await loadCopies()
    const parent = first.createExecutionControl({ shutdownTimeoutMs: 100 })
    const inherited = second.createExecutionControl({ signal: parent.signal })
    const longer = second.createExecutionControl({ signal: parent.signal, shutdownTimeoutMs: 500 })
    const shorter = second.createExecutionControl({ signal: parent.signal, shutdownTimeoutMs: 50 })
    try {
      expect(inherited.shutdownTimeoutMs).toBe(100)
      expect(longer.shutdownTimeoutMs).toBe(100)
      expect(shorter.shutdownTimeoutMs).toBe(50)
    } finally { inherited.dispose(); longer.dispose(); shorter.dispose(); parent.dispose() }
  })

  it('preserves the original deadline kind and first-stop timestamp', async () => {
    const { first, second } = await loadCopies()
    const parent = first.createExecutionControl({ deadlineAt: 50, shutdownTimeoutMs: 100 })
    const child = second.createExecutionControl({ signal: parent.signal })
    try {
      await vi.advanceTimersByTimeAsync(75)
      expect(child.signal.reason).toBe(parent.signal.reason)
      expect(second.isExecutionStopped(parent.signal.reason)).toBe(true)
      expect(child.signal.reason).toMatchObject({ code: 'DEADLINE_EXCEEDED', stoppedAt: 50 })
      expect(() => child.throwIfStopped()).toThrow(expect.objectContaining({ code: 'DEADLINE_EXCEEDED' }))
      expect(first.executionShutdownDeadline(parent)).toBe(150)
      expect(second.executionShutdownDeadline(child)).toBe(150)
      expect(() => second.resumeExecutionAfterCleanup(child)).toThrow(expect.objectContaining({ code: 'DEADLINE_EXCEEDED' }))
    } finally { child.dispose(); parent.dispose() }
  })

  it('shares cached normal-cleanup deadlines only for the same options object', async () => {
    const { first, second } = await loadCopies()
    const options = { shutdownTimeoutMs: 100 }
    expect(first.executionShutdownDeadline(options)).toBe(100)
    await vi.advanceTimersByTimeAsync(75)
    expect(second.executionShutdownDeadline(options)).toBe(100)
    expect(second.executionShutdownDeadline({ shutdownTimeoutMs: 100 })).toBe(175)
    first.resumeExecutionAfterCleanup(options)
    expect(second.executionShutdownDeadline(options)).toBe(175)
  })

  it('keeps foreign siblings isolated while their parent owns both scopes', async () => {
    const { first, second } = await loadCopies()
    const parent = first.createExecutionControl({ shutdownTimeoutMs: 100 })
    const active = first.createExecutionControl(parent)
    const sibling = second.createExecutionControl({ signal: parent.signal })
    const native = Promise.withResolvers<void>()
    first.trackExecutionCleanup(native.promise, active)
    let parentDrained = false
    try {
      await second.drainExecutionCleanup(sibling)
      const drain = second.drainExecutionCleanup(parent).then(() => { parentDrained = true })
      await vi.advanceTimersByTimeAsync(50)
      expect(parentDrained).toBe(false)
      native.resolve()
      await drain
    } finally { native.resolve(); active.dispose(); sibling.dispose(); parent.dispose() }
  })

  it('does not combine operations sharing an unowned caller signal or change its reason', async () => {
    const { first, second } = await loadCopies()
    const caller = new AbortController()
    const reason = new Error('private caller context')
    const originalReason = Object.getOwnPropertyDescriptors(reason)
    const originalKeys = Reflect.ownKeys(caller.signal)
    const active = first.createExecutionControl({ signal: caller.signal })
    const independent = second.createExecutionControl({ signal: caller.signal })
    const native = Promise.withResolvers<void>()
    first.trackExecutionCleanup(native.promise, active)
    try {
      caller.abort(reason)
      await second.drainExecutionCleanup(independent)
      expect(vi.getTimerCount()).toBe(0)
      expect(Reflect.ownKeys(caller.signal)).toEqual(originalKeys)
      expect(caller.signal.reason).toBe(reason)
      expect(Object.getOwnPropertyDescriptors(reason)).toEqual(originalReason)
      expect(independent.signal.reason).toMatchObject({ code: 'CANCELLED', message: 'Execution cancelled' })
    } finally { native.resolve(); active.dispose(); independent.dispose() }
  })

  it('times out foreign cleanup at the original bound without extending later drains', async () => {
    const { first, second } = await loadCopies()
    const caller = new AbortController()
    const parent = first.createExecutionControl({ signal: caller.signal, shutdownTimeoutMs: 100 })
    const child = second.createExecutionControl({ signal: parent.signal })
    const native = Promise.withResolvers<void>()
    second.trackExecutionCleanup(native.promise, child)
    const settle = (work: Promise<void>) => work.then(() => ({ code: 'completed' }), (error: unknown) => error)
    const drains: Promise<unknown>[] = []
    try {
      caller.abort()
      await vi.advanceTimersByTimeAsync(75)
      drains.push(settle(first.drainExecutionCleanup(parent)), settle(second.drainExecutionCleanup(child)))
      await vi.advanceTimersByTimeAsync(25)
      expect(await drains[0]).toMatchObject({ code: 'CLEANUP_TIMEOUT' })
      expect(await drains[1]).toMatchObject({ code: 'CLEANUP_TIMEOUT' })
      expect(vi.getTimerCount()).toBe(0)
    } finally { native.resolve(); await Promise.all(drains); child.dispose(); parent.dispose() }
  })

  it('releases settled registrations before repeated foreign drains', async () => {
    const { first, second } = await loadCopies()
    const parent = first.createExecutionControl({ shutdownTimeoutMs: 100 })
    const child = second.createExecutionControl({ signal: parent.signal })
    try {
      await second.trackExecutionCleanup(Promise.resolve(), child)
      await first.drainExecutionCleanup(parent)
      await vi.advanceTimersByTimeAsync(200)
      await second.drainExecutionCleanup(parent)
      expect(vi.getTimerCount()).toBe(0)
    } finally { child.dispose(); parent.dispose() }
  })

  it('preserves stop markers through usage clones without changing the original', async () => {
    const { first, second } = await loadCopies()
    const { withUsage } = await import('../../../src/core/usage.js')
    const { observeUsageError } = await import('../../../src/adapters/ai/usage.js')
    const original = new first.ExecutionStoppedError('DEADLINE_EXCEEDED')
    const descriptors = Object.getOwnPropertyDescriptors(original)
    const usage = { requests: 1, inputTokens: null, outputTokens: null, costUsd: 0, paidEquivalentUsd: 0, model: 'fixture' }
    for (const clone of [withUsage(original, usage), observeUsageError(original, [{ inputTokens: null, outputTokens: null }])]) {
      expect(second.isExecutionStopped(clone)).toBe(true)
      expect(clone).toMatchObject({ code: 'DEADLINE_EXCEEDED', stoppedAt: 0, message: 'Execution deadline exceeded' })
    }
    expect(Object.getOwnPropertyDescriptors(original)).toEqual(descriptors)
    const key = Symbol.for('@bosdev/lexaflow/execution-stopped-error')
    expect(Object.getOwnPropertyDescriptor(original, key)).toMatchObject({ enumerable: false, configurable: false, writable: false })
    expect(Object.keys(original)).not.toContain(String(key))
  })

  it.each([
    Object.freeze({ version: 2, code: 'CANCELLED', stoppedAt: 0 }),
    Object.freeze({ version: 1, code: 'UNKNOWN', stoppedAt: 0 }),
    Object.freeze({ version: 1, code: 'CANCELLED', stoppedAt: Number.NaN }),
    Object.freeze({ version: 1, code: 'CANCELLED', stoppedAt: 0, message: 'private context' }),
    { version: 1, code: 'CANCELLED', stoppedAt: 0 },
  ])('rejects malformed or mutable stop markers: %j', async marker => {
    const { second } = await loadCopies()
    const error = Object.defineProperties(new Error('Execution cancelled'), {
      name: { value: 'ExecutionStoppedError' }, code: { value: 'CANCELLED' }, stoppedAt: { value: 0 },
      [Symbol.for('@bosdev/lexaflow/execution-stopped-error')]: { value: marker },
    })
    expect(second.isExecutionStopped(error)).toBe(false)
    expect(second.isExecutionStopped(new Error('CANCELLED: private context'))).toBe(false)
  })

  it('does not evaluate hostile stop-marker or public-field getters', async () => {
    const { first, second } = await loadCopies()
    const read = vi.fn(() => { throw new Error('private context') })
    const key = Symbol.for('@bosdev/lexaflow/execution-stopped-error')
    const markerGetter = Object.defineProperty(new Error(), key, { get: read })
    const payload = Object.freeze(Object.defineProperties({}, {
      version: { value: 1 }, code: { get: read }, stoppedAt: { value: 0 },
    }))
    const payloadGetter = Object.defineProperty(new Error(), key, { value: payload })
    const publicGetter = new first.ExecutionStoppedError('CANCELLED')
    Object.defineProperty(publicGetter, 'stoppedAt', { get: read })
    for (const error of [markerGetter, payloadGetter, publicGetter]) {
      expect(second.isExecutionStopped(error)).toBe(false)
    }
    expect(read).not.toHaveBeenCalled()
    expect(second.isExecutionStopped(new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('private context') } }))).toBe(false)
  })
})
