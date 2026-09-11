import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { LexaflowConfig } from '../../../src/types/config.js'
import type { TranslationAdapter } from '../../../src/types/adapter.js'
import type { OutputEmitter } from '../../../src/types/emitter.js'
import {
  DEFAULT_SOURCE_LOCALE,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_LOCK_FILE,
  DEFAULT_CONTEXT_SEPARATOR,
  DEFAULT_INTERPOLATION,
  DEFAULT_OUTPUT,
  DEFAULT_WATCH,
  DEFAULT_TRANSLATION,
  DEFAULT_VALIDATION,
} from '../../../src/config/defaults.js'

let chokidarHandlers: Record<string, Function[]>
const chokidarClose = vi.fn()
const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('chokidar', () => ({
  watch: vi.fn(() => {
    const mockWatcher = {
      on(event: string, handler: Function) {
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

const mockRunPipeline = vi.fn(async () => ({ translated: 1, pending: 0, skipped: 0, failed: 0, errors: [] }))
vi.mock('../../../src/core/engine.js', () => ({
  runPipeline: mockRunPipeline,
}))

const { createWatcher } = await import('../../../src/watch/watcher.js')
const { watch: chokidarWatch } = await import('chokidar')

function emitChokidar(event: string, ...args: unknown[]) {
  for (const handler of chokidarHandlers[event] ?? []) handler(...args)
}

function mockConfig(overrides?: Partial<LexaflowConfig>): LexaflowConfig {
  return {
    sourceLocale: DEFAULT_SOURCE_LOCALE,
    targetLocales: ['de'],
    sourceFiles: ['src/**/*.json'],
    outputFormat: 'vue-i18n',
    outputDir: DEFAULT_OUTPUT_DIR,
    lockFile: DEFAULT_LOCK_FILE,
    interpolation: { ...DEFAULT_INTERPOLATION },
    contextSeparator: DEFAULT_CONTEXT_SEPARATOR,
    output: { ...DEFAULT_OUTPUT },
    watch: { ...DEFAULT_WATCH },
    translation: { ...DEFAULT_TRANSLATION },
    validation: { ...DEFAULT_VALIDATION },
    adapter: 'deepl',
    ...overrides,
  }
}

function mockAdapter(): TranslationAdapter {
  return {
    name: 'mock',
    translateBatch: vi.fn(async () => ({ translations: [] })),
    checkStatus: vi.fn(async () => ({ available: true })),
    validateConfig: vi.fn(),
  }
}

function mockEmitter(): OutputEmitter {
  return {
    name: 'mock',
    emit: vi.fn(async () => []),
  }
}

function makeWatcher(overrides?: Partial<LexaflowConfig>) {
  return createWatcher({
    config: mockConfig(overrides),
    adapter: mockAdapter(),
    emitter: mockEmitter(),
    cwd: '/tmp/test',
  })
}

describe('createWatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    chokidarHandlers = {}
    chokidarClose.mockClear()
    mockLogger.info.mockClear()
    mockLogger.warn.mockClear()
    mockLogger.error.mockClear()
    mockRunPipeline.mockClear()
    mockRunPipeline.mockResolvedValue({ translated: 1, pending: 0, skipped: 0, failed: 0, errors: [] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('stopWatch cleans up watcher', async () => {
    const watcher = makeWatcher()
    const promise = watcher.start()
    watcher.stop()
    await promise

    expect(chokidarClose).toHaveBeenCalled()
  })

  it('error recovery: pipeline error does not crash watcher', async () => {
    mockRunPipeline.mockRejectedValueOnce(new Error('Malformed file'))

    const watcher = makeWatcher()
    const startPromise = watcher.start()

    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledOnce()

    // Watcher still works after error
    mockRunPipeline.mockResolvedValueOnce({ translated: 1, pending: 0, skipped: 0, failed: 0, errors: [] })
    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledTimes(2)

    watcher.stop()
    await startPromise
  })

  it('handles add and unlink events', async () => {
    const watcher = makeWatcher()
    const startPromise = watcher.start()

    emitChokidar('add', 'src/new.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledOnce()

    emitChokidar('unlink', 'src/old.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledTimes(2)

    watcher.stop()
    await startPromise
  })

  it('debounces rapid changes into single pipeline run', async () => {
    const watcher = makeWatcher()
    const startPromise = watcher.start()

    emitChokidar('change', 'src/a.json')
    emitChokidar('change', 'src/b.json')
    emitChokidar('change', 'src/c.json')
    emitChokidar('add', 'src/d.json')

    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledOnce()

    watcher.stop()
    await startPromise
  })

  it('watches glob base directories instead of glob patterns', async () => {
    const watcher = makeWatcher({ sourceFiles: ['src/**/*.json', 'src/*.yaml', 'extra/en.json'] })
    const startPromise = watcher.start()

    expect(vi.mocked(chokidarWatch)).toHaveBeenCalledWith(
      ['/tmp/test/src', '/tmp/test/extra/en.json'],
      expect.objectContaining({ cwd: '/tmp/test', ignoreInitial: true }),
    )

    watcher.stop()
    await startPromise
  })

  it('ignores events for files not matching sourceFiles', async () => {
    const watcher = makeWatcher()
    const startPromise = watcher.start()

    emitChokidar('change', 'src/readme.md')
    emitChokidar('add', 'other/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).not.toHaveBeenCalled()

    emitChokidar('change', 'src/nested/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledOnce()

    watcher.stop()
    await startPromise
  })

  it('forwards translate options to the pipeline', async () => {
    const watcher = createWatcher({
      config: mockConfig(),
      adapter: mockAdapter(),
      emitter: mockEmitter(),
      cwd: '/tmp/test',
      translateOptions: { dry: true, locales: ['de'] },
    })
    const startPromise = watcher.start()

    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)
    expect(mockRunPipeline).toHaveBeenCalledWith(expect.anything(), { dry: true, locales: ['de'] })

    watcher.stop()
    await startPromise
  })

  it('warns with pending count and appends usage when stopped', async () => {
    mockRunPipeline.mockResolvedValueOnce({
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

    emitChokidar('change', 'src/test.json')
    await vi.advanceTimersByTimeAsync(600)

    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Stopped (quota), 3 pending: daily quota exhausted, usage 4 requests, 20 input / 8 output tokens',
    )

    watcher.stop()
    await startPromise
  })

  it('skips excluded directories', async () => {
    const watcher = makeWatcher()
    const startPromise = watcher.start()

    const ignored = vi.mocked(chokidarWatch).mock.lastCall?.[1]?.ignored
    if (typeof ignored !== 'function') throw new Error('expected ignored to be a function')
    expect(ignored('/tmp/test/src/node_modules/pkg/en.json')).toBe(true)
    expect(ignored('/tmp/test/src/en.json')).toBe(false)

    watcher.stop()
    await startPromise
  })

  it('SIGINT triggers graceful shutdown', async () => {
    const watcher = makeWatcher()
    const startPromise = watcher.start()

    process.emit('SIGINT', 'SIGINT')
    await startPromise

    expect(chokidarClose).toHaveBeenCalled()
  })

  it('cleans up signal handlers after stop', async () => {
    const sigintBefore = process.listenerCount('SIGINT')

    const watcher = makeWatcher()
    const startPromise = watcher.start()
    watcher.stop()
    await startPromise

    expect(process.listenerCount('SIGINT')).toBe(sigintBefore)
  })
})
