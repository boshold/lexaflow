import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { LexaflowConfig } from '../../../src/types/config.js'
import { testConfig } from '../../support/config.js'
import type { GroupTranslateResult } from '../../../src/types/group-engine.js'
import { RunStoppedError } from '../../../src/core/errors.js'
import { ExecutionCleanupError } from '../../../src/core/execution-control.js'
import { WriteResourceError } from '../../../src/lock/coordinator.js'
import { GroupLockError } from '../../../src/lock/v8-errors.js'

let chokidarHandlers: Record<string, Array<(...args: unknown[]) => void>>
const chokidarClose = vi.fn()
const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('chokidar', () => ({
  watch: vi.fn(() => {
    const mockWatcher = {
      on(event: string, handler: (...args: unknown[]) => void) {
        if (!chokidarHandlers[event]) chokidarHandlers[event] = []
        chokidarHandlers[event]!.push(handler)
        return mockWatcher
      },
      close: chokidarClose,
    }
    return mockWatcher
  }),
}))

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => mockLogger,
}))

const emptyResult = (): GroupTranslateResult => ({ translated: 1, pending: 0, skipped: 0, failed: 0, errors: [], duration: 0, toTranslate: 0, protected: 0, untracked: 0, invalid: 0, sourceFilesWritten: 0, diagnostics: [] })
const mockRunPipeline = vi.fn(async (_options?: import('../../../src/types/group-engine.js').GroupTranslateOptions): Promise<GroupTranslateResult> => emptyResult())

const { createWatcher } = await import('../../../src/watch/watcher.js')
const { watch: chokidarWatch } = await import('chokidar')

function emitChokidar(event: string, ...args: unknown[]) {
  for (const handler of chokidarHandlers[event] ?? []) handler(...args)
}

function mockConfig(overrides?: Partial<LexaflowConfig>): LexaflowConfig {
  return { ...testConfig({ sourceFiles: ['src/**/*.json'], adapter: 'deepl' }), ...overrides }
}

function makeWatcher(overrides?: Partial<LexaflowConfig>, handleSignals?: boolean) {
  return createWatcher({
    config: mockConfig(overrides),
    translate: mockRunPipeline,
    cwd: '/tmp/test',
    ...(handleSignals === undefined ? {} : { handleSignals }),
  })
}

describe('createWatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    chokidarHandlers = {}
    chokidarClose.mockReset()
    mockLogger.info.mockClear()
    mockLogger.warn.mockClear()
    mockLogger.error.mockClear()
    mockRunPipeline.mockClear()
    mockRunPipeline.mockResolvedValue(emptyResult())
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts idle without invoking grouped translation', async () => {
    const watcher = makeWatcher()
    const pending = watcher.start()
    emitChokidar('ready')
    expect(mockRunPipeline).not.toHaveBeenCalled()
    await watcher.stop()
    await pending
  })

  it('stopWatch cleans up watcher', async () => {
    const watcher = makeWatcher()
    const promise = watcher.start()
    emitChokidar('ready')
    await watcher.stop()
    await promise

    expect(chokidarClose).toHaveBeenCalled()
  })

  it('error recovery: pipeline error does not crash watcher', async () => {
    mockRunPipeline.mockResolvedValueOnce({ ...emptyResult(), diagnostics: [{ code: 'SOURCE_INVALID', message: 'Malformed file', severity: 'error' }] })

    const watcher = makeWatcher()
    const startPromise = watcher.start()
    emitChokidar('ready')

    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledOnce()

    // Watcher still works after error
    mockRunPipeline.mockResolvedValueOnce(emptyResult())
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledTimes(2)

    await watcher.stop()
    await startPromise
  })

  it('handles add and unlink events', async () => {
    const watcher = makeWatcher()
    const startPromise = watcher.start()
    emitChokidar('ready')

    emitChokidar('add', 'src/new.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledOnce()

    emitChokidar('unlink', 'src/old.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledTimes(2)

    await watcher.stop()
    await startPromise
  })

  it('debounces rapid changes into single pipeline run', async () => {
    const watcher = makeWatcher()
    const startPromise = watcher.start()
    emitChokidar('ready')

    emitChokidar('change', 'src/a.json')
    emitChokidar('change', 'src/b.json')
    emitChokidar('change', 'src/c.json')
    emitChokidar('add', 'src/d.json')

    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledOnce()

    await watcher.stop()
    await startPromise
  })

  it('watches glob base directories instead of glob patterns', async () => {
    const watcher = makeWatcher({ sourceFiles: ['src/**/*.json', 'src/*.yaml', 'extra/en.json'] })
    const startPromise = watcher.start()
    emitChokidar('ready')

    expect(vi.mocked(chokidarWatch)).toHaveBeenCalledWith(
      ['/tmp/test/src', '/tmp/test/extra/en.json'],
      expect.objectContaining({ cwd: '/tmp/test', ignoreInitial: true }),
    )

    await watcher.stop()
    await startPromise
  })

  it('ignores events for files not matching sourceFiles', async () => {
    const watcher = makeWatcher()
    const startPromise = watcher.start()
    emitChokidar('ready')

    emitChokidar('change', 'src/readme.md')
    emitChokidar('add', 'other/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).not.toHaveBeenCalled()

    emitChokidar('change', 'src/nested/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledOnce()

    await watcher.stop()
    await startPromise
  })

  it('forwards translate options to the pipeline', async () => {
    const watcher = createWatcher({
      config: mockConfig(),
      translate: mockRunPipeline,
      cwd: '/tmp/test',
      translateOptions: { dry: true, locales: ['de'] },
    })
    const startPromise = watcher.start()
    emitChokidar('ready')

    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledWith(expect.objectContaining({ dry: true, locales: ['de'], signal: expect.any(AbortSignal) }))

    await watcher.stop()
    await startPromise
  })

  it('warns with pending count and appends usage when stopped', async () => {
    mockRunPipeline.mockResolvedValueOnce({
      ...emptyResult(),
      translated: 2,
      pending: 3,
      skipped: 1,
      failed: 0,
      errors: [],
      stopped: { reason: 'quota', message: 'daily quota exhausted', pending: 3 },
      usage: {
        perLocale: {},
        total: {
          requests: 4,
          inputTokens: 20,
          outputTokens: 8,
          costUsd: 0,
          paidEquivalentUsd: 0.1,
          model: 'test-model',
        },
      },
    })
    const watcher = makeWatcher()
    const startPromise = watcher.start()
    emitChokidar('ready')

    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)

    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Stopped (quota), 3 pending: daily quota exhausted, usage 4 requests, 20 input / 8 output tokens',
    )

    await watcher.stop()
    await startPromise
  })

  it('skips excluded directories', async () => {
    const watcher = makeWatcher()
    const startPromise = watcher.start()
    emitChokidar('ready')

    const ignored = vi.mocked(chokidarWatch).mock.lastCall?.[1]?.ignored
    if (typeof ignored !== 'function') throw new Error('expected ignored to be a function')
    expect(ignored('/tmp/test/src/node_modules/pkg/en.json')).toBe(true)
    expect(ignored('/tmp/test/src/en.json')).toBe(false)

    await watcher.stop()
    await startPromise
  })

  it('does not touch process signals by default', async () => {
    const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]
    const watcher = makeWatcher()
    const startPromise = watcher.start()
    emitChokidar('ready')
    await startPromise
    expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual(before)
    await watcher.stop()
  })

  it.each([
    ['write guard contention', () => new WriteResourceError(['/tmp/test/lock'], 'Timed out waiting for write resources')],
    ['conflicted lock', () => new GroupLockError('LOCK_INVALID_JSON', '/tmp/test/lock', 'Invalid lock JSON')],
  ])('retries after %s instead of ending the session', async (_name, error) => {
    mockRunPipeline.mockRejectedValueOnce(error()).mockRejectedValueOnce(error())
    const watcher = makeWatcher()
    const startPromise = watcher.start()
    emitChokidar('ready')
    const session = await startPromise
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockRunPipeline).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockRunPipeline).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(5000)
    expect(mockRunPipeline).toHaveBeenCalledTimes(3)
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('retrying in 1000 ms (1/5)'))
    await watcher.stop()
    await expect(session.closed).resolves.toBeUndefined()
  })

  it('ends the session on a lock of an unsupported version', async () => {
    const error = new GroupLockError('LOCK_UNSUPPORTED_VERSION', '/tmp/test/lock', 'Unsupported lock version')
    mockRunPipeline.mockRejectedValue(error)
    const watcher = makeWatcher()
    const startPromise = watcher.start()
    emitChokidar('ready')
    const session = await startPromise
    const closed = expect(session.closed).rejects.toBe(error)
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600 + 2 * 1000)
    await closed
    expect(mockRunPipeline).toHaveBeenCalledOnce()
  })

  it('bounds contention retries and keeps watching', async () => {
    mockRunPipeline.mockRejectedValue(new WriteResourceError(['/tmp/test/lock'], 'Timed out waiting for write resources'))
    const watcher = makeWatcher()
    const startPromise = watcher.start()
    emitChokidar('ready')
    const session = await startPromise
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600 + 6 * 1000)
    expect(mockRunPipeline).toHaveBeenCalledTimes(6)
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('gave up after 5 retries'))
    mockRunPipeline.mockResolvedValue(emptyResult())
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledTimes(7)
    await watcher.stop()
    await expect(session.closed).resolves.toBeUndefined()
  })

  it('SIGINT triggers graceful shutdown when signal handling is enabled', async () => {
    const watcher = makeWatcher(undefined, true)
    const startPromise = watcher.start()
    emitChokidar('ready')

    const session = await startPromise
    process.emit('SIGINT', 'SIGINT')
    await session.closed

    expect(chokidarClose).toHaveBeenCalled()
  })

  it('cleans up signal handlers after stop', async () => {
    const sigintBefore = process.listenerCount('SIGINT')

    const watcher = makeWatcher(undefined, true)
    const startPromise = watcher.start()
    emitChokidar('ready')
    await watcher.stop()
    await startPromise

    expect(process.listenerCount('SIGINT')).toBe(sigintBefore)
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

describe('watch session ownership', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    chokidarHandlers = {}
    chokidarClose.mockReset()
    mockRunPipeline.mockReset()
    mockRunPipeline.mockResolvedValue(emptyResult())
  })
  afterEach(() => vi.useRealTimers())

  it('resolves startup only at ready and retains lifetime until awaited close', async () => {
    const watcher = makeWatcher()
    const started = vi.fn()
    const pending = watcher.start().then(session => { started(); return session })
    expect(watcher.start()).not.toBeUndefined()
    await Promise.resolve()
    expect(started).not.toHaveBeenCalled()
    emitChokidar('ready')
    const session = await pending
    const closed = vi.fn()
    void session.closed.then(closed)
    await Promise.resolve()
    expect(closed).not.toHaveBeenCalled()
    const drained = deferred<void>()
    chokidarClose.mockReturnValue(drained.promise)
    const stop = session.stop()
    expect(session.stop()).toBe(stop)
    await Promise.resolve()
    expect(closed).not.toHaveBeenCalled()
    drained.resolve()
    await stop
    expect(closed).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels delayed work without dispatching a translation', async () => {
    const watcher = makeWatcher()
    const pending = watcher.start()
    emitChokidar('ready')
    const session = await pending
    emitChokidar('change', 'src/test.json')
    await session.stop()
    await vi.runAllTimersAsync()
    expect(mockRunPipeline).not.toHaveBeenCalled()
  })

  it('serializes held work and coalesces subsequent edits', async () => {
    const held = deferred<GroupTranslateResult>()
    mockRunPipeline.mockReturnValueOnce(held.promise)
    const watcher = makeWatcher()
    const pending = watcher.start()
    emitChokidar('ready')
    const session = await pending
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    emitChokidar('change', 'src/one.json')
    emitChokidar('add', 'src/two.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledTimes(1)
    held.resolve(emptyResult())
    await vi.advanceTimersByTimeAsync(0)
    expect(mockRunPipeline).toHaveBeenCalledTimes(2)
    await session.stop()
  })

  it('aborts and drains active work before closing; pending cycles are cancelled', async () => {
    const drained = deferred<GroupTranslateResult>()
    let signal: AbortSignal | undefined
    mockRunPipeline.mockImplementationOnce(async options => {
      signal = options?.signal
      return drained.promise
    })
    const watcher = makeWatcher()
    const pending = watcher.start()
    emitChokidar('ready')
    const session = await pending
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    emitChokidar('change', 'src/test.json')
    const stopped = vi.fn()
    const stop = session.stop().then(stopped)
    await Promise.resolve()
    expect(signal?.aborted).toBe(true)
    expect(stopped).not.toHaveBeenCalled()
    drained.resolve(emptyResult())
    await stop
    await vi.runAllTimersAsync()
    expect(mockRunPipeline).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects startup failure once and awaits watcher disposal', async () => {
    const watcher = makeWatcher()
    const pending = watcher.start()
    const error = new Error('watch backend failed')
    const rejected = expect(pending).rejects.toBe(error)
    emitChokidar('error', error)
    await rejected
    await expect(watcher.stop()).rejects.toBe(error)
    expect(chokidarClose).toHaveBeenCalledOnce()
  })

  it('rejects fatal background failures and removes signal handlers', async () => {
    const before = process.listenerCount('SIGINT')
    const watcher = makeWatcher()
    const pending = watcher.start()
    emitChokidar('ready')
    const session = await pending
    const error = new Error('unexpected provider failure')
    const rejected = expect(session.closed).rejects.toBe(error)
    mockRunPipeline.mockRejectedValueOnce(error)
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    await rejected
    await expect(session.stop()).rejects.toBe(error)
    expect(process.listenerCount('SIGINT')).toBe(before)
    expect(chokidarClose).toHaveBeenCalledOnce()
  })

  it('cancels startup/stop races without orphaning a watcher', async () => {
    const watcher = makeWatcher()
    const pending = watcher.start()
    const rejected = expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    await watcher.stop()
    await rejected
    expect(chokidarClose).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the original absolute deadline through cycles and closes while idle', async () => {
    const deadlineAt = Date.now() + 2000
    const watcher = createWatcher({ config: mockConfig(), translate: mockRunPipeline, cwd: '/tmp/test', translateOptions: { mode: 'missing', humanEdits: 'preserve', deadlineAt } })
    const pending = watcher.start()
    emitChokidar('ready')
    const session = await pending
    const rejected = expect(session.closed).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' })
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledTimes(2)
    for (const [options] of mockRunPipeline.mock.calls) expect(options).toMatchObject({ deadlineAt, mode: 'missing', humanEdits: 'preserve' })
    await vi.advanceTimersByTimeAsync(800)
    await rejected
    expect(chokidarClose).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds cleanup when an extension ignores cancellation', async () => {
    const held = deferred<GroupTranslateResult>()
    mockRunPipeline.mockReturnValueOnce(held.promise)
    const watcher = createWatcher({ config: mockConfig(), translate: mockRunPipeline, cwd: '/tmp/test', translateOptions: { shutdownTimeoutMs: 50 } })
    const pending = watcher.start()
    emitChokidar('ready')
    const session = await pending
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    const rejected = expect(session.stop()).rejects.toThrow('Watcher shutdown timed out')
    await vi.advanceTimersByTimeAsync(50)
    await rejected
    await expect(session.closed).rejects.toThrow('Watcher shutdown timed out')
    held.resolve(emptyResult())
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('still drains active translation when watcher close fails', async () => {
    const held = deferred<GroupTranslateResult>()
    mockRunPipeline.mockReturnValueOnce(held.promise)
    const watcher = makeWatcher()
    const pending = watcher.start()
    emitChokidar('ready')
    const session = await pending
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    const error = new Error('backend close failed')
    chokidarClose.mockRejectedValueOnce(error)
    const finished = vi.fn()
    const rejected = expect(session.stop().finally(finished)).rejects.toBe(error)
    await vi.advanceTimersByTimeAsync(0)
    expect(finished).not.toHaveBeenCalled()
    held.resolve(emptyResult())
    await rejected
    await expect(session.closed).rejects.toBe(error)
  })

  it('snapshots caller policy and removes upstream cancellation listeners', async () => {
    const controller = new AbortController()
    const add = vi.spyOn(controller.signal, 'addEventListener')
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    const options = { locales: ['de'], mode: 'missing' as const, signal: controller.signal }
    const watcher = createWatcher({ config: mockConfig(), translate: mockRunPipeline, cwd: '/tmp/test', translateOptions: options })
    const pending = watcher.start()
    emitChokidar('ready')
    const session = await pending
    options.locales.push('fr')
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledWith(expect.objectContaining({ locales: ['de'], mode: 'missing' }))
    controller.abort()
    await session.closed
    expect(add).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects deadline expiry during startup before readiness', async () => {
    const watcher = createWatcher({ config: mockConfig(), translate: mockRunPipeline, cwd: '/tmp/test', translateOptions: { deadlineAt: Date.now() + 50 } })
    const rejected = expect(watcher.start()).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' })
    await vi.advanceTimersByTimeAsync(50)
    await rejected
    expect(chokidarClose).toHaveBeenCalledOnce()
    expect(mockRunPipeline).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('observes synchronous watcher construction failure and cleans up control listeners', async () => {
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    const error = new Error('watch construction failed')
    vi.mocked(chokidarWatch).mockImplementationOnce(() => { throw error })
    const watcher = createWatcher({ config: mockConfig(), translate: mockRunPipeline, cwd: '/tmp/test', translateOptions: { signal: controller.signal, deadlineAt: Date.now() + 1000 } })
    await expect(watcher.start()).rejects.toBe(error)
    expect(remove).toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects active cleanup failures after stop starts and reports the failure once', async () => {
    const before = process.listenerCount('SIGINT')
    const held = deferred<GroupTranslateResult>()
    mockRunPipeline.mockReturnValueOnce(held.promise)
    const watcher = makeWatcher()
    const pending = watcher.start()
    emitChokidar('ready')
    const session = await pending
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    mockLogger.info.mockClear()
    const error = new Error('custom callback cleanup failed')
    const stop = session.stop()
    const rejected = expect(stop).rejects.toBe(error)
    const closed = expect(session.closed).rejects.toBe(error)
    await Promise.resolve()
    held.reject(error)
    await Promise.all([rejected, closed])
    await expect(session.stop()).rejects.toBe(error)
    expect(chokidarClose).toHaveBeenCalledOnce()
    expect(mockLogger.info).toHaveBeenCalledExactlyOnceWith('Watcher stopped')
    expect(process.listenerCount('SIGINT')).toBe(before)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports retained counters and usage without suppressing cleanup failure', async () => {
    const held = deferred<GroupTranslateResult>()
    mockRunPipeline.mockReturnValueOnce(held.promise)
    const watcher = makeWatcher()
    const pending = watcher.start()
    emitChokidar('ready')
    const session = await pending
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    mockLogger.info.mockClear()
    const failure = new ExecutionCleanupError({ ...emptyResult(), translated: 2, pending: 1, cancelled: true,
      usage: { perLocale: {}, total: { requests: 3, inputTokens: 12, outputTokens: null, costUsd: 0, paidEquivalentUsd: null, model: 'fixture' } } })
    const stopped = expect(session.stop()).rejects.toBe(failure)
    const closed = expect(session.closed).rejects.toBe(failure)
    await Promise.resolve()
    held.reject(failure)
    await Promise.all([stopped, closed])
    expect(mockLogger.info.mock.calls.filter(([message]) => message !== 'Watcher stopped')).toEqual([
      ['Translated 2, skipped 0, failed 0, usage 3 requests, 12 input / null output tokens'],
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports retained CI partial counters and usage when cancellation starts shutdown', async () => {
    const held = deferred<GroupTranslateResult>()
    mockRunPipeline.mockReturnValueOnce(held.promise)
    const watcher = createWatcher({ config: mockConfig(), translate: mockRunPipeline, cwd: '/tmp/test', translateOptions: { ci: true } })
    const pending = watcher.start()
    emitChokidar('ready')
    const session = await pending
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    mockLogger.info.mockClear()
    const stop = session.stop()
    await Promise.resolve()
    held.reject(new RunStoppedError({
      ...emptyResult(), translated: 2, pending: 1, cancelled: true,
      usage: { perLocale: {}, total: { requests: 3, inputTokens: 12, outputTokens: null, costUsd: 0, paidEquivalentUsd: null, model: 'fixture' } },
    }, 'CI mode: 2 translations needed, 0 failed'))
    await stop
    await session.closed
    expect(mockLogger.info.mock.calls.filter(([message]) => message !== 'Watcher stopped')).toEqual([
      ['Translated 2, skipped 0, failed 0, usage 3 requests, 12 input / null output tokens'],
    ])
    expect(chokidarClose).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

})
