import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createEngine as createActualEngine } from '../../../lexaflow-library/src/api/engine.js'
import type { WatchSession } from '../../../lexaflow-library/src/types/group-engine.js'

// Mock lexaflow-library
const mockWatchSession: WatchSession = {
  closed: Promise.resolve(),
  stop: vi.fn(async () => {}),
}
const mockEngine = {
  translate: vi.fn(async () => ({ translated: 0, pending: 0, skipped: 0, failed: 0, errors: [], duration: 0 })),
  validate: vi.fn(async () => ({ isValid: true, errors: [] })),
  status: vi.fn(async () => ({ locales: [], totalKeys: 0 })),
  watch: vi.fn(async (): Promise<WatchSession> => mockWatchSession),
  stopWatch: vi.fn(async () => {}),
}
const mockLogger = { error: vi.fn() }

const mockCreateEngine = vi.fn(() => mockEngine)

vi.mock('@bosdev/lexaflow-library', () => ({
  createEngine: mockCreateEngine,
}))

// Mock @nuxt/kit
import type { NuxtLexaflowOptions } from '../../src/module.js'

type MockNuxt = ReturnType<typeof createMockNuxt>
let capturedSetup: ((options: NuxtLexaflowOptions, nuxt: MockNuxt) => Promise<void>) | undefined

vi.mock('@nuxt/kit', () => ({
  useLogger: vi.fn(() => mockLogger),
  defineNuxtModule: vi.fn((definition: { setup: typeof capturedSetup }) => {
    capturedSetup = definition.setup
    return definition
  }),
}))

function createMockNuxt(dev = false) {
  const hooks: Record<string, (() => void | Promise<void>)[]> = {}
  return {
    options: { dev },
    hook(name: string, fn: () => void | Promise<void>) {
      if (!hooks[name]) hooks[name] = []
      hooks[name]!.push(fn)
    },
    async triggerHook(name: string) {
      for (const fn of hooks[name] ?? []) await fn()
    },
    _hooks: hooks,
  }
}

// Import module to trigger defineNuxtModule
await import('../../src/module.js')

describe('lexaflow-nuxt module', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('creates engine with config overrides', async () => {
    const nuxt = createMockNuxt()
    await capturedSetup!({ watchOnDev: true, targetLocales: ['de'] }, nuxt)

    expect(mockCreateEngine).toHaveBeenCalledWith({ targetLocales: ['de'] })
  })

  it('defers DeepL API key readiness through createEngine', async () => {
    process.env.TEST_KEY = 'resolved-key'
    const config = {
      targetLocales: ['de'],
      sourceFiles: ['translations/**/*.json'],
      outputFormat: 'vue-i18n' as const,
      adapter: 'deepl',
      deepl: { apiKey: '$TEST_KEY' },
    }

    expect(() => createActualEngine(config)).not.toThrow()
    delete process.env.TEST_KEY
    const engine = createActualEngine({ ...config, sourceFiles: [] })
    expect(await engine.translate({ check: true })).toMatchObject({ pending: 0 })
    expect(await engine.translate({ dry: true })).toMatchObject({ pending: 0 })
    expect(await engine.status()).toMatchObject({ totalKeys: 0 })
  })

  it('does not pass watchOnDev to createEngine', async () => {
    const nuxt = createMockNuxt()
    await capturedSetup!({ watchOnDev: true, sourceLocale: 'en' }, nuxt)

    const passedConfig = mockCreateEngine.mock.calls[0]![0]
    expect(passedConfig).not.toHaveProperty('watchOnDev')
    expect(passedConfig).toEqual({ sourceLocale: 'en' })
  })

  it('dev mode: registers watch on ready and stopWatch on close', async () => {
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    expect(nuxt._hooks['ready']).toHaveLength(1)
    expect(nuxt._hooks['close']).toHaveLength(1)

    await nuxt.triggerHook('ready')
    expect(mockEngine.watch).toHaveBeenCalledOnce()

    await nuxt.triggerHook('close')
    expect(mockEngine.stopWatch).toHaveBeenCalledOnce()
  })

  it('dev readiness waits for startup without waiting for the session lifetime', async () => {
    const startup = Promise.withResolvers<WatchSession>()
    const lifetime = Promise.withResolvers<void>()
    mockEngine.watch.mockReturnValueOnce(startup.promise)
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    let ready = false
    const readiness = nuxt.triggerHook('ready').then(() => { ready = true })
    await Promise.resolve()
    expect(ready).toBe(false)

    startup.resolve({ closed: lifetime.promise, stop: mockWatchSession.stop })
    await readiness
    expect(ready).toBe(true)
    expect(mockLogger.error).not.toHaveBeenCalled()

    lifetime.resolve()
    await nuxt.triggerHook('close')
  })

  it('observes a fatal background failure once without exposing its diagnostic', async () => {
    const lifetime = Promise.withResolvers<void>()
    const session: WatchSession = { closed: lifetime.promise, stop: mockWatchSession.stop }
    mockEngine.watch.mockResolvedValueOnce(session).mockResolvedValueOnce(session)
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)
    await nuxt.triggerHook('ready')
    await nuxt.triggerHook('ready')

    lifetime.reject(new Error('private-provider-diagnostic'))
    await Promise.resolve()

    expect(mockLogger.error).toHaveBeenCalledExactlyOnceWith(
      'Translation watcher stopped after an error. Restart the development server to resume watching.',
    )
    await nuxt.triggerHook('close')
  })

  it('propagates startup failure through the ready hook', async () => {
    const failure = new Error('Watcher startup failed')
    mockEngine.watch.mockRejectedValueOnce(failure)
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    await expect(nuxt.triggerHook('ready')).rejects.toBe(failure)
    expect(mockLogger.error).not.toHaveBeenCalled()
    await nuxt.triggerHook('close')
    expect(mockEngine.stopWatch).toHaveBeenCalledOnce()
  })

  it('keeps close pending until watcher shutdown finishes', async () => {
    const stopped = Promise.withResolvers<void>()
    mockEngine.stopWatch.mockReturnValueOnce(stopped.promise)
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)
    await nuxt.triggerHook('ready')

    let closed = false
    const closing = nuxt.triggerHook('close').then(() => { closed = true })
    await Promise.resolve()
    expect(mockEngine.stopWatch).toHaveBeenCalledOnce()
    expect(closed).toBe(false)

    stopped.resolve()
    await closing
    expect(closed).toBe(true)
  })

  it('awaits engine shutdown while watch startup is still pending', async () => {
    const startup = Promise.withResolvers<WatchSession>()
    const stopped = Promise.withResolvers<void>()
    mockEngine.watch.mockReturnValueOnce(startup.promise)
    mockEngine.stopWatch.mockReturnValueOnce(stopped.promise)
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    const readiness = nuxt.triggerHook('ready')
    let closed = false
    const closing = nuxt.triggerHook('close').then(() => { closed = true })
    await Promise.resolve()
    expect(mockEngine.stopWatch).toHaveBeenCalledOnce()
    expect(closed).toBe(false)

    stopped.resolve()
    startup.resolve(mockWatchSession)
    await Promise.all([readiness, closing])
    expect(closed).toBe(true)
  })

  it('propagates shutdown failure through the close hook', async () => {
    const failure = new Error('Watcher shutdown failed')
    mockEngine.stopWatch.mockRejectedValueOnce(failure)
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    await expect(nuxt.triggerHook('close')).rejects.toBe(failure)
  })

  it('dev mode: watchOnDev=false disables watch', async () => {
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: false }, nuxt)

    expect(nuxt._hooks['ready']).toBeUndefined()
    expect(nuxt._hooks['close']).toBeUndefined()
  })

  it('production mode: no watch hooks registered', async () => {
    const nuxt = createMockNuxt(false)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    expect(nuxt._hooks['ready']).toBeUndefined()
    expect(nuxt._hooks['close']).toBeUndefined()
  })

  it('registers build:before hook for translate', async () => {
    const nuxt = createMockNuxt()
    await capturedSetup!({ watchOnDev: true }, nuxt)

    expect(nuxt._hooks['build:before']).toHaveLength(1)

    await nuxt.triggerHook('build:before')
    expect(mockEngine.translate).toHaveBeenCalledWith({ ci: true })
  })

  it('dev mode: does NOT register build:before hook', async () => {
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    expect(nuxt._hooks['build:before']).toBeUndefined()
  })

  it('uses shared engine instance across hooks', async () => {
    const nuxt = createMockNuxt(false)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    // Only one engine created
    expect(mockCreateEngine).toHaveBeenCalledOnce()

    // build:before registered in prod mode
    await nuxt.triggerHook('build:before')
    expect(mockEngine.translate).toHaveBeenCalledOnce()
  })
})
