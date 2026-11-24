import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useLogger } from '@nuxt/kit'
import type { LoadConfigOptions, TranslateResult, ValidationResult, WatchSession } from '@bosdev/lexaflow-library'

const { createEngine: createActualEngine, DEFAULT_TRANSLATION, ConfigError, GroupEngineError } =
  await vi.importActual<typeof import('@bosdev/lexaflow-library')>('@bosdev/lexaflow-library')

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
const mockLogger = { error: vi.fn(), warn: vi.fn() }

const mockCreateAdapter = vi.fn(async () => ({}))
interface MockConfigLoad {
  config: object
  cwd: string
  configFiles: string[]
  createAdapter?: typeof mockCreateAdapter
}
const mockLoad = vi.fn(async (options: LoadConfigOptions): Promise<MockConfigLoad> => ({ config: {}, cwd: options.cwd ?? '', configFiles: [], createAdapter: mockCreateAdapter }))
const mockCreateEngine = vi.fn((_loaded: unknown) => mockEngine)
const loadOptions = (overrides: LoadConfigOptions['overrides'], configFile?: string) => ({ cwd: '/synthetic/project-a', configFile, overrides, defaults: { outputFormat: 'nuxt-i18n' }, requireAiProvider: false })

vi.mock('@bosdev/lexaflow-library', () => ({
  loadLexaflowConfigWithSources: mockLoad,
  createLoadedEngine: mockCreateEngine,
  GroupEngineError,
  ConfigError,
}))

// Mock @nuxt/kit
import type { NuxtLexaflowOptions } from '../../src/module.js'

type MockNuxt = ReturnType<typeof createMockNuxt>
let capturedMeta: unknown
let capturedDefaults: NuxtLexaflowOptions | undefined
let capturedSetup: ((options: NuxtLexaflowOptions, nuxt: MockNuxt) => Promise<void>) | undefined

vi.mock('@nuxt/kit', () => ({
  useLogger: vi.fn(() => mockLogger),
  defineNuxtModule: vi.fn((definition: { setup: typeof capturedSetup; defaults: NuxtLexaflowOptions; meta: unknown }) => {
    capturedMeta = definition.meta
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

  it('registers the documented config key and supported Nuxt major', () => {
    expect(capturedMeta).toEqual({ name: '@bosdev/lexaflow-nuxt', configKey: 'lexaflow', compatibility: { nuxt: '^4.0.0' } })
  })

  it('keeps config errors readable up to the 1500 character boundary', async () => {
    const prefix = 'Translation configuration is invalid: '
    for (const length of [1499, 1500, 1501]) {
      const detail = 'x'.repeat(length - prefix.length)
      mockLoad.mockRejectedValueOnce(new ConfigError(detail))
      const full = prefix + detail
      await expect(capturedSetup!({}, createMockNuxt())).rejects.toMatchObject({
        code: 'CONFIG_INVALID', exitCode: 2, message: length <= 1500 ? full : full.slice(0, 1500) + '…',
      })
    }
  })

  it.each(['A', 'QA_RULE_9', 'A'.repeat(128), 'A'.repeat(129), 'lowercase', '1INVALID', 'UPPER lower', 'bad.UPPER', 'A!'])(
    'prints only a complete public diagnostic code for %s', async rule => {
      const permitted = rule === 'A' || rule === 'QA_RULE_9' || rule.length === 128
      mockEngine.validate.mockResolvedValueOnce({ isValid: false, errors: [{ rule, key: 'greeting', file: 'en.json', message: 'private' }], warnings: [] })
      const nuxt = createMockNuxt()
      await capturedSetup!({}, nuxt)
      await expect(nuxt.triggerHook('build:before')).rejects.toMatchObject({
        code: 'QA_FINDINGS', exitCode: 1, message: `Translation configuration, source or present output failed validation${permitted ? ' (' + rule + ')' : ''}.`,
      })
    },
  )

  it('rejects invalid builds even when the engine supplied no findings', async () => {
    mockEngine.validate.mockResolvedValueOnce({ isValid: false, errors: [], warnings: [] })
    const nuxt = createMockNuxt()
    await capturedSetup!({ translateOnBuild: true }, nuxt)
    await expect(nuxt.triggerHook('build:before')).rejects.toMatchObject({
      code: 'QA_FINDINGS', exitCode: 1, message: 'Translation configuration, source or present output failed validation.',
    })
    expect(mockEngine.translate).not.toHaveBeenCalled()
  })

  it('propagates unexpected loader and provider startup errors unchanged', async () => {
    const failure = new Error('Unexpected startup error')
    mockLoad.mockRejectedValueOnce(failure)
    await expect(capturedSetup!({}, createMockNuxt())).rejects.toBe(failure)
    mockCreateAdapter.mockRejectedValueOnce(failure)
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)
    await expect(nuxt.triggerHook('ready')).rejects.toBe(failure)
    expect(mockEngine.watch).not.toHaveBeenCalled()
  })

  it('supports a loaded dev config without a deferred adapter factory', async () => {
    const nuxt = createMockNuxt(true)
    mockLoad.mockResolvedValueOnce({ config: {}, cwd: nuxt.options.rootDir, configFiles: [] })
    await capturedSetup!({ watchOnDev: true }, nuxt)
    await nuxt.triggerHook('ready')
    expect(mockEngine.watch).toHaveBeenCalledOnce()
    expect(useLogger).toHaveBeenCalledExactlyOnceWith('lexaflow')
    await nuxt.triggerHook('close')
  })

  it('allows warning diagnostics for an otherwise successful translation', async () => {
    mockEngine.translate.mockResolvedValueOnce({ ...successfulResult, outdatedProtected: 0,
      diagnostics: [{ code: 'AI_CLI_MISSING', severity: 'warning', message: 'optional provider' }] })
    const nuxt = createMockNuxt()
    await capturedSetup!({ translateOnBuild: true }, nuxt)
    await expect(nuxt.triggerHook('build:before')).resolves.toBeUndefined()
    expect(mockLogger.warn).not.toHaveBeenCalled()
  })

  it('creates engine with config overrides', async () => {
    const nuxt = createMockNuxt()
    await capturedSetup!({ watchOnDev: true, targetLocales: ['de'], configFile: 'i18n/lexaflow.config.ts' }, nuxt)

    expect(mockLoad).toHaveBeenCalledWith(loadOptions({ targetLocales: ['de'] }, 'i18n/lexaflow.config.ts'))
    expect(mockCreateEngine).toHaveBeenCalledWith(await mockLoad.mock.results[0]!.value)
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

  it('does not pass module options to the loader overrides', async () => {
    const nuxt = createMockNuxt()
    await capturedSetup!({ watchOnDev: true, sourceLocale: 'en' }, nuxt)

    expect(mockLoad.mock.calls[0]![0].overrides).toEqual({ sourceLocale: 'en' })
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
    await vi.waitFor(() => expect(mockEngine.watch).toHaveBeenCalledOnce())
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
    expect(mockLoad).toHaveBeenCalledWith(loadOptions({ translation }))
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

  it('warns about outdated hand-written values without failing the build', async () => {
    mockEngine.translate.mockResolvedValueOnce({ ...successfulResult, outdatedProtected: 2 })
    const nuxt = createMockNuxt()
    await capturedSetup!({ translateOnBuild: true }, nuxt)
    await expect(nuxt.triggerHook('build:before')).resolves.toBeUndefined()
    expect(useLogger).toHaveBeenCalledExactlyOnceWith('lexaflow')
    expect(mockLogger.warn).toHaveBeenCalledExactlyOnceWith('2 outdated hand-written value(s) kept; update them by hand or adopt them.')
  })

  const failures: Array<[Partial<TranslateResult>, string, number]> = [
    [{ pending: 1, protected: 1 }, 'TRANSLATIONS_PENDING', 1],
    [{ failed: 1 }, 'PROVIDER_ERROR', 1],
    [{ diagnostics: [{ code: 'AI_SDK_MISSING', severity: 'error', message: 'private' }] }, 'PROVIDER_NOT_READY', 2],
    ...['AI_CLI_MISSING', 'AI_NOT_LOGGED_IN'].map((code): [Partial<TranslateResult>, string, number] =>
      [{ diagnostics: [{ code, severity: 'error', message: 'private' }] }, 'PROVIDER_NOT_READY', 2]),
    ...['SOURCE_CHANGED', 'OUTPUT_CHANGED', 'CONCURRENT_MODIFICATION'].map((code): [Partial<TranslateResult>, string, number] =>
      [{ diagnostics: [{ code, severity: 'error', message: 'private' }] }, code, 1]),
    [{ errors: [{ key: 'x', locale: 'en', error: 'private' }] }, 'PROVIDER_ERROR', 1],
    [{ stopped: { reason: 'quota', pending: 1, message: 'private' } }, 'QUOTA_STOPPED', 4],
    [{ stopped: { reason: 'budget', pending: 1, message: 'private' } }, 'BUDGET_STOPPED', 4],
    [{ stopped: { reason: 'batch', pending: 1, message: 'private' } }, 'BATCH_STOPPED', 4],
    [{ stopped: { reason: 'fatal', pending: 1, message: 'private' } }, 'FATAL_STOPPED', 1],
    [{ cancelled: true }, 'CANCELLED', 130],
    [{ deadlineExceeded: true }, 'DEADLINE_EXCEEDED', 1],
    [{ diagnostics: [{ code: 'MESSAGE_SYNTAX_INVALID', severity: 'error', message: 'private' }] }, 'QA_FINDINGS', 1],
  ]
  it.each(failures)('rejects unsuccessful opt-in %j with %s', async (partial, code, exitCode) => {
    mockEngine.translate.mockResolvedValueOnce({ ...successfulResult, ...partial })
    const nuxt = createMockNuxt()
    await capturedSetup!({ translateOnBuild: true }, nuxt)
    const operation = nuxt.triggerHook('build:before')
    await expect(operation).rejects.toMatchObject({ name: 'GroupCommandError', code, exitCode, message: 'Opted-in build translation did not complete successfully.' })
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
    expect(mockCreateAdapter).not.toHaveBeenCalled()
    expect(mockEngine.watch).not.toHaveBeenCalled()
    expect(mockEngine.stopWatch).toHaveBeenCalledOnce()
    drain.resolve()
    await Promise.all([first, second])
  })

  it('skips watcher startup when Nuxt closes during provider resolution', async () => {
    const provider = Promise.withResolvers<object>()
    mockCreateAdapter.mockReturnValueOnce(provider.promise)
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)
    const ready = nuxt.triggerHook('ready')
    expect(mockCreateAdapter).toHaveBeenCalledOnce()
    const close = nuxt.triggerHook('close')
    provider.resolve({})
    await Promise.all([ready, close])
    expect(mockEngine.watch).not.toHaveBeenCalled()
  })

  it('drains a late startup session before close resolves', async () => {
    const startup = Promise.withResolvers<WatchSession>()
    const drain = Promise.withResolvers<void>()
    const stop = vi.fn(() => drain.promise)
    mockEngine.watch.mockReturnValueOnce(startup.promise)
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)
    const ready = nuxt.triggerHook('ready')
    await vi.waitFor(() => expect(mockEngine.watch).toHaveBeenCalledOnce())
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


  it('types config loading errors and keeps their actionable message', async () => {
    mockLoad.mockRejectedValueOnce(new ConfigError('Invalid lexaflow config:\n  - targetLocales: Invalid input'))
    await expect(capturedSetup!({}, createMockNuxt())).rejects.toMatchObject({ code: 'CONFIG_INVALID', exitCode: 2, message: 'Translation configuration is invalid: Invalid lexaflow config:\n  - targetLocales: Invalid input' })
    mockCreateEngine.mockImplementationOnce(() => { throw new ConfigError('Source files a.json and b.json both map to namespace "a"') })
    await expect(capturedSetup!({}, createMockNuxt())).rejects.toMatchObject({ code: 'CONFIG_INVALID', message: expect.stringContaining('both map to namespace') })
  })

  it('types deferred configuration errors', async () => {
    mockEngine.validate.mockRejectedValueOnce(new ConfigError('Source file x.json does not match source.path'))
    const nuxt = createMockNuxt()
    await capturedSetup!({}, nuxt)
    await expect(nuxt.triggerHook('build:before')).rejects.toMatchObject({ code: 'CONFIG_INVALID', exitCode: 2, message: 'Translation configuration is invalid: Source file x.json does not match source.path' })
  })

  it('types opted-in missing credentials with the variable name', async () => {
    mockEngine.translate.mockRejectedValueOnce(new ConfigError('AI_KEY_MISSING: no API key for provider "anthropic"; set ANTHROPIC_API_KEY or ai.providers.anthropic.apiKey'))
    const nuxt = createMockNuxt()
    await capturedSetup!({ translateOnBuild: true }, nuxt)
    await expect(nuxt.triggerHook('build:before')).rejects.toMatchObject({ code: 'PROVIDER_NOT_READY', exitCode: 2, message: expect.stringContaining('set ANTHROPIC_API_KEY') })
  })

  it('reports a missing key once at dev startup, keeps the server running and starts no watcher', async () => {
    mockCreateAdapter.mockRejectedValueOnce(new ConfigError('AI_KEY_MISSING: no API key for provider "anthropic"; set ANTHROPIC_API_KEY or ai.providers.anthropic.apiKey'))
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)
    await expect(nuxt.triggerHook('ready')).resolves.toBeUndefined()
    await nuxt.triggerHook('ready')
    expect(mockEngine.watch).not.toHaveBeenCalled()
    expect(mockLogger.error).toHaveBeenCalledExactlyOnceWith('Translation watcher not started: AI_KEY_MISSING: no API key for provider "anthropic"; set ANTHROPIC_API_KEY or ai.providers.anthropic.apiKey')
    await nuxt.triggerHook('close')
  })

  it('resolves no provider without watchOnDev or translateOnBuild', async () => {
    const dev = createMockNuxt(true)
    await capturedSetup!({}, dev)
    const build = createMockNuxt(false)
    await capturedSetup!({}, build)
    await build.triggerHook('build:before')
    expect(mockCreateAdapter).not.toHaveBeenCalled()
    expect(mockEngine.translate).not.toHaveBeenCalled()
  })

})
