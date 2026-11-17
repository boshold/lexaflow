import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createEngine as createActualEngine } from '../../../lexaflow-library/src/api/engine.js'
import { DEFAULT_TRANSLATION } from '../../../lexaflow-library/src/config/defaults.js'
import type { TranslateResult } from '../../../lexaflow-library/src/types/engine.js'
import type { ValidationResult } from '../../../lexaflow-library/src/types/validation.js'
import { ConfigError } from '../../../lexaflow-library/src/core/errors.js'
import { GroupEngineError } from '../../../lexaflow-library/src/api/group-engine.js'
import type { WatchSession } from '../../../lexaflow-library/src/types/group-engine.js'

const successfulResult: TranslateResult = { translated: 0, pending: 0, skipped: 0, failed: 0, errors: [], duration: 0, toTranslate: 0, protected: 0, untracked: 0, invalid: 0, sourceFilesWritten: 0, diagnostics: [] }
const mockWatchSession: WatchSession = {
  closed: Promise.resolve(),
  stop: vi.fn(async () => {}),
}
const mockEngine = {
  translate: vi.fn(async (): Promise<TranslateResult> => ({ ...successfulResult })),
  validate: vi.fn(async (): Promise<ValidationResult> => ({ isValid: true, errors: [], warnings: [] })),
  status: vi.fn(async () => ({ locales: [], totalKeys: 0 })),
  watch: vi.fn(async (): Promise<WatchSession> => mockWatchSession),
  stopWatch: vi.fn(async () => {}),
}
const mockLogger = { error: vi.fn() }

const mockCreateEngine = vi.fn((_config: Partial<import('../../../lexaflow-library/src/types/config.js').LexaflowConfig>, _options: { cwd: string }) => mockEngine)

vi.mock('@bosdev/lexaflow-library', () => ({
  createEngine: mockCreateEngine,
  GroupEngineError,
  ConfigError,
}))

// Mock @nuxt/kit
import type { NuxtLexaflowOptions } from '../../src/module.js'

type MockNuxt = ReturnType<typeof createMockNuxt>
let capturedDefaults: NuxtLexaflowOptions | undefined
let capturedSetup: ((options: NuxtLexaflowOptions, nuxt: MockNuxt) => Promise<void>) | undefined

vi.mock('@nuxt/kit', () => ({
  useLogger: vi.fn(() => mockLogger),
  defineNuxtModule: vi.fn((definition: { setup: typeof capturedSetup; defaults: NuxtLexaflowOptions }) => {
    capturedDefaults = definition.defaults
    capturedSetup = definition.setup
    return definition
  }),
}))

function createMockNuxt(dev = false) {
  const hooks: Record<string, (() => void | Promise<void>)[]> = {}
  return {
    options: { dev, rootDir: '/synthetic/project-a' },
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
    mockEngine.watch.mockReset().mockResolvedValue(mockWatchSession)
    mockEngine.stopWatch.mockReset().mockResolvedValue(undefined)
    mockEngine.translate.mockResolvedValue({ ...successfulResult })
    mockEngine.validate.mockResolvedValue({ isValid: true, errors: [], warnings: [] })
  })

  it('creates engine with config overrides', async () => {
    const nuxt = createMockNuxt()
    await capturedSetup!({ watchOnDev: true, targetLocales: ['de'] }, nuxt)

    expect(mockCreateEngine).toHaveBeenCalledWith({ targetLocales: ['de'] }, { cwd: '/synthetic/project-a' })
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

  it('registers provider-free build validation by default', async () => {
    const nuxt = createMockNuxt()
    await capturedSetup!({ watchOnDev: true }, nuxt)

    expect(nuxt._hooks['build:before']).toHaveLength(1)

    await nuxt.triggerHook('build:before')
    expect(mockEngine.validate).toHaveBeenCalledOnce()
    expect(mockEngine.translate).not.toHaveBeenCalled()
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
    expect(mockEngine.validate).toHaveBeenCalledOnce()
  })

  it('defaults both provider opt-ins to false', async () => {
    expect(capturedDefaults).toEqual({ watchOnDev: false, translateOnBuild: false })
    const nuxt = createMockNuxt(true)
    await capturedSetup!({}, nuxt)
    expect(nuxt._hooks).toEqual({})
    expect(mockEngine.watch).not.toHaveBeenCalled()
  })

  it('strips both module options and preserves cwd', async () => {
    const cwd = process.cwd()
    const translation = { ...DEFAULT_TRANSLATION, mode: 'missing', humanEdits: 'preserve' } satisfies NonNullable<NuxtLexaflowOptions['translation']>
    await capturedSetup!({ watchOnDev: true, translateOnBuild: true, translation }, createMockNuxt())
    expect(mockCreateEngine).toHaveBeenCalledWith({ translation }, { cwd: '/synthetic/project-a' })
    expect(process.cwd()).toBe(cwd)
  })

  it.each([
    ['CONFIG_INVALID', 'CONFIG_INVALID', 2],
    ['SOURCE_INVALID', 'SOURCE_INVALID', 2],
    ['SOURCE_COLLISION', 'SOURCE_INVALID', 2],
    ['OUTPUT_INVALID', 'OUTPUT_INVALID', 2],
    ['MESSAGE_SYNTAX_INVALID', 'QA_FINDINGS', 1],
  ])('maps invalid %s to safe typed %s', async (rule, code, exitCode) => {
    mockEngine.validate.mockResolvedValueOnce({ isValid: false, errors: [{ rule, key: 'greeting', file: 'source.json', message: 'secret diagnostic' }], warnings: [] })
    const nuxt = createMockNuxt()
    await capturedSetup!({ translateOnBuild: true }, nuxt)
    const operation = nuxt.triggerHook('build:before')
    await expect(operation).rejects.toMatchObject({ name: 'GroupCommandError', code, exitCode, key: 'greeting', file: 'source.json' })
    await expect(operation).rejects.not.toThrow('secret diagnostic')
    expect(mockEngine.translate).not.toHaveBeenCalled()
  })

  it('preserves thrown persistence and provider readiness errors', async () => {
    const nuxt = createMockNuxt()
    await capturedSetup!({ translateOnBuild: true }, nuxt)
    const persistence = new GroupEngineError({ code: 'RECOVERY_REQUIRED', exitCode: 3, message: 'Recovery required.' })
    mockEngine.validate.mockRejectedValueOnce(persistence)
    await expect(nuxt.triggerHook('build:before')).rejects.toBe(persistence)
    const readiness = new GroupEngineError({ code: 'PROVIDER_NOT_READY', exitCode: 2, message: 'Provider unavailable.' })
    mockEngine.translate.mockRejectedValueOnce(readiness)
    await expect(nuxt.triggerHook('build:before')).rejects.toBe(readiness)
  })

  it.each([0, 3])('allows successful opt-in with %i translated groups', async translated => {
    mockEngine.translate.mockResolvedValueOnce({ ...successfulResult, translated })
    const nuxt = createMockNuxt()
    await capturedSetup!({ translateOnBuild: true }, nuxt)
    await nuxt.triggerHook('build:before')
    expect(mockEngine.validate).toHaveBeenCalledOnce()
    expect(mockEngine.translate).toHaveBeenCalledExactlyOnceWith()
    expect(mockEngine.validate.mock.invocationCallOrder[0]).toBeLessThan(mockEngine.translate.mock.invocationCallOrder[0]!)
  })

  const failures: Array<[Partial<TranslateResult>, string, number]> = [
    [{ pending: 1, protected: 1 }, 'TRANSLATIONS_PENDING', 3],
    [{ failed: 1 }, 'PROVIDER_ERROR', 3],
    [{ diagnostics: [{ code: 'AI_SDK_MISSING', severity: 'error', message: 'private' }] }, 'PROVIDER_NOT_READY', 2],
    [{ diagnostics: [{ code: 'SOURCE_CHANGED', severity: 'error', message: 'private' }] }, 'SOURCE_CHANGED', 3],
    [{ errors: [{ key: 'x', locale: 'en', error: 'private' }] }, 'PROVIDER_ERROR', 3],
    [{ stopped: { reason: 'quota', pending: 1, message: 'private' } }, 'QUOTA_STOPPED', 4],
    [{ stopped: { reason: 'budget', pending: 1, message: 'private' } }, 'BUDGET_STOPPED', 4],
    [{ cancelled: true }, 'CANCELLED', 130],
    [{ deadlineExceeded: true }, 'DEADLINE_EXCEEDED', 3],
    [{ diagnostics: [{ code: 'MESSAGE_SYNTAX_INVALID', severity: 'error', message: 'private' }] }, 'QA_FINDINGS', 3],
  ]
  it.each(failures)('rejects unsuccessful opt-in %j with %s', async (partial, code, exitCode) => {
    mockEngine.translate.mockResolvedValueOnce({ ...successfulResult, ...partial })
    const nuxt = createMockNuxt()
    await capturedSetup!({ translateOnBuild: true }, nuxt)
    const operation = nuxt.triggerHook('build:before')
    await expect(operation).rejects.toMatchObject({ name: 'GroupCommandError', code, exitCode })
    await expect(operation).rejects.not.toThrow('private')
  })

  it('memoizes repeated close and forbids startup after closing', async () => {
    const drain = Promise.withResolvers<void>()
    mockEngine.stopWatch.mockReturnValueOnce(drain.promise)
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)
    const first = nuxt.triggerHook('close')
    const second = nuxt.triggerHook('close')
    await nuxt.triggerHook('ready')
    expect(mockEngine.watch).not.toHaveBeenCalled()
    expect(mockEngine.stopWatch).toHaveBeenCalledOnce()
    drain.resolve()
    await Promise.all([first, second])
  })

  it('drains a late startup session before close resolves', async () => {
    const startup = Promise.withResolvers<WatchSession>()
    const drain = Promise.withResolvers<void>()
    const stop = vi.fn(() => drain.promise)
    mockEngine.watch.mockReturnValueOnce(startup.promise)
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)
    const ready = nuxt.triggerHook('ready')
    let closed = false
    const close = nuxt.triggerHook('close').then(() => { closed = true })
    startup.resolve({ closed: Promise.resolve(), stop })
    await ready
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce())
    expect(closed).toBe(false)
    drain.resolve()
    await close
    expect(closed).toBe(true)
  })


  it('types and redacts constructor configuration errors', async () => {
    mockCreateEngine.mockImplementationOnce(() => { throw new ConfigError('private config') })
    await expect(capturedSetup!({}, createMockNuxt())).rejects.toMatchObject({ code: 'CONFIG_INVALID', exitCode: 2, message: 'Translation configuration is invalid.' })
  })

  it('types and redacts deferred configuration errors', async () => {
    mockEngine.validate.mockRejectedValueOnce(new ConfigError('private source pattern'))
    const nuxt = createMockNuxt()
    await capturedSetup!({}, nuxt)
    await expect(nuxt.triggerHook('build:before')).rejects.toMatchObject({ code: 'CONFIG_INVALID', exitCode: 2, message: 'Translation configuration is invalid.' })
  })

  it('types and redacts opted-in missing credentials', async () => {
    mockEngine.translate.mockRejectedValueOnce(new ConfigError('private credential reference'))
    const nuxt = createMockNuxt()
    await capturedSetup!({ translateOnBuild: true }, nuxt)
    await expect(nuxt.triggerHook('build:before')).rejects.toMatchObject({ code: 'PROVIDER_NOT_READY', exitCode: 2, message: 'The selected translation provider is not ready.' })
  })

})
