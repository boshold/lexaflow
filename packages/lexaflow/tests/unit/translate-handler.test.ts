import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LexaflowConfig, LexaflowEngine, TranslateResult } from '@bosdev/lexaflow-library'

const loggerLog = vi.hoisted(() => vi.fn())
const loggerError = vi.hoisted(() => vi.fn())
const loggerWarn = vi.hoisted(() => vi.fn())

vi.mock('@bosdev/lexaflow-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bosdev/lexaflow-library')>()
  return {
    adapterCapabilities: actual.adapterCapabilities,
    FLAGGED_REVIEW_SHARE: actual.FLAGGED_REVIEW_SHARE,
    effectiveTier: actual.effectiveTier,
    isAiProvider: actual.isAiProvider,
    createEngine: vi.fn(),
    loadLexaflowConfig: vi.fn(),
    createLogger: vi.fn(() => ({
      info: vi.fn(),
      warn: loggerWarn,
      error: loggerError,
      debug: vi.fn(),
      log: loggerLog,
    })),
  }
})

const pickAiProvider = vi.hoisted(() => vi.fn())
vi.mock('../../src/cli/provider-picker.js', () => ({ EXIT_CANCELLED: 130, pickAiProvider }))

import { createEngine, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import type { LoadConfigOptions, ProviderDetection } from '@bosdev/lexaflow-library'
import { translateHandler } from '../../src/cli/commands/translate.js'
import type { TranslateCliOptions } from '../../src/options.js'

const mockLoadConfig = vi.mocked(loadLexaflowConfig)
const mockCreateEngine = vi.mocked(createEngine)

function successResult(overrides?: Partial<TranslateResult>): TranslateResult {
  return {
    translated: 5,
    pending: 0,
    skipped: 0,
    failed: 0,
    errors: [],
    duration: 100,
    ...overrides,
  }
}

function mockEngine(overrides?: Partial<LexaflowEngine>): LexaflowEngine {
  return {
    translate: vi.fn(async () => successResult()),
    validate: vi.fn(async () => ({ isValid: true, errors: [], warnings: [] })),
    status: vi.fn(async () => ({ locales: [], totalKeys: 0 })),
    watch: vi.fn(async () => {}),
    stopWatch: vi.fn(),
    ...overrides,
  }
}

function configError(message: string): Error {
  const error = new Error(message)
  error.name = 'ConfigError'
  return error
}

describe('translateHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLoadConfig.mockResolvedValue({} as LexaflowConfig)
  })

  it('warns when --include-adopted is passed without --force', async () => {
    mockCreateEngine.mockReturnValue(mockEngine())

    expect(await translateHandler({ includeAdopted: true })).toBe(0)
    expect(loggerWarn).toHaveBeenCalledWith('--include-adopted has no effect without --force')

    loggerWarn.mockClear()
    await translateHandler({ includeAdopted: true, force: true })
    expect(loggerWarn).not.toHaveBeenCalledWith('--include-adopted has no effect without --force')
  })

  it('returns 2 for an unreadable lock file', async () => {
    const error = new Error('Lock file /tmp/lock.json is not valid JSON (Unexpected token). Fix or delete it.')
    error.name = 'LockFileError'
    mockCreateEngine.mockReturnValue(mockEngine({ translate: vi.fn(async () => { throw error }) }))

    expect(await translateHandler({})).toBe(2)
  })

  it('calls engine.translate with correct options', async () => {
    const engine = mockEngine()
    mockCreateEngine.mockReturnValue(engine)

    const opts: TranslateCliOptions = { dry: true, force: false }
    await translateHandler(opts)

    expect(mockLoadConfig).toHaveBeenCalledWith({
      configFile: undefined,
      overrides: undefined,
    })
    expect(mockCreateEngine).toHaveBeenCalled()
    expect(engine.translate).toHaveBeenCalledWith({
      dry: true,
      ci: undefined,
      force: false,
      prune: undefined,
      locales: undefined,
      keys: undefined,
    })
  })

  it('--dry passes dry=true', async () => {
    const engine = mockEngine()
    mockCreateEngine.mockReturnValue(engine)

    await translateHandler({ dry: true })

    const callArg = vi.mocked(engine.translate).mock.calls[0]![0]
    expect(callArg?.dry).toBe(true)
  })

  it('--force passes force=true', async () => {
    const engine = mockEngine()
    mockCreateEngine.mockReturnValue(engine)

    await translateHandler({ force: true })

    const callArg = vi.mocked(engine.translate).mock.calls[0]![0]
    expect(callArg?.force).toBe(true)
  })

  it('--locales parsed to array', async () => {
    const engine = mockEngine()
    mockCreateEngine.mockReturnValue(engine)

    await translateHandler({ locales: 'de, fr, es' })

    const callArg = vi.mocked(engine.translate).mock.calls[0]![0]
    expect(callArg?.locales).toEqual(['de', 'fr', 'es'])
  })

  it('exit code 0 on success', async () => {
    const engine = mockEngine()
    mockCreateEngine.mockReturnValue(engine)

    const code = await translateHandler({})
    expect(code).toBe(0)
  })

  it('prints measured usage returned by the engine', async () => {
    const measured = {
      requests: 2,
      inputTokens: 120,
      outputTokens: 40,
      cacheReadTokens: 20,
      costUsd: 0,
      paidEquivalentUsd: 0.0002,
      model: 'google/gemini-dated',
    }
    const engine = mockEngine({
      translate: vi.fn(async () => successResult({
        usage: { perLocale: { de: measured }, total: measured },
      })),
    })
    mockCreateEngine.mockReturnValue(engine)
    await translateHandler({})

    expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining(
      'Usage (google/gemini-dated, tier: free)\nLocale      Requests  Input tok  Output tok  Cost',
    ))
    expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining(
      'de                 2        120          40  $0.0000 (list $0.0002)',
    ))
  })

  it('names the hand-written locales of the run', async () => {
    mockCreateEngine.mockReturnValue(mockEngine({
      translate: vi.fn(async () => successResult({ handWritten: ['en'] })),
    }))

    expect(await translateHandler({ check: true })).toBe(0)
    expect(loggerLog).toHaveBeenCalledWith('Hand-written: en (only missing and source-changed values are translated)')
  })

  it('prints the flagged review count after the usage report', async () => {
    const measured = { requests: 3, inputTokens: 30, outputTokens: 15, costUsd: 0, paidEquivalentUsd: 0.0001, model: 'google/gemini-dated' }
    mockCreateEngine.mockReturnValue(mockEngine({
      translate: vi.fn(async () => successResult({ usage: { perLocale: { es: measured }, total: measured }, reviewFlagged: { es: { flagged: 2, total: 40 } } })),
    }))

    expect(await translateHandler({})).toBe(0)
    expect(loggerLog).toHaveBeenCalledWith('Review flagged es: 2 of 40 item(s)')
  })

  it('prints accepted echoes after the usage report', async () => {
    const measured = { requests: 3, inputTokens: 30, outputTokens: 15, costUsd: 0, paidEquivalentUsd: 0.0001, model: 'google/gemini-dated' }
    mockCreateEngine.mockReturnValue(mockEngine({
      translate: vi.fn(async () => successResult({ usage: { perLocale: { es: measured }, total: measured }, acceptedEchoes: { es: 2 } })),
    }))

    expect(await translateHandler({})).toBe(0)
    expect(loggerLog).toHaveBeenCalledWith('Accepted echoes es: 2 (same as the source after a single-item request; check with lexaflow qa)')
  })

  it('prints lowered batch sizes after the usage report', async () => {
    const measured = { requests: 24, inputTokens: 240, outputTokens: 120, costUsd: 0, paidEquivalentUsd: 0.001, model: 'google/gemini-dated' }
    mockCreateEngine.mockReturnValue(mockEngine({
      translate: vi.fn(async () => successResult({
        usage: { perLocale: { es: measured }, total: measured },
        batchSizeChanges: { es: [{ afterBatch: 2, from: 40, to: 20 }] },
      })),
    }))
    await translateHandler({})

    expect(loggerLog).toHaveBeenCalledWith('Batch size es: 40 -> 20 after batch 2')
  })

  it('prints non-zero dry estimate and budget reports', async () => {
    const estimate = {
      requests: 2,
      inputTokens: 324,
      outputTokens: 5,
      costUsd: 0,
      paidEquivalentUsd: 0.000334,
      model: 'google/gemini-test',
    }
    const engine = mockEngine({
      translate: vi.fn(async () => successResult({
        estimate: { perLocale: { de: estimate }, total: estimate },
      })),
    })
    mockCreateEngine.mockReturnValue(engine)

    expect(await translateHandler({ dry: true, maxCost: '1' })).toBe(0)
    expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining(
      'Estimate (google/gemini-test, tier: free)\nLocale      Requests  Input tok  Output tok  Cost',
    ))
    expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining(
      'de                 2        324           5  $0.0000 (list $0.0003)',
    ))
    expect(loggerLog).toHaveBeenCalledWith(
      'Budget: $1.00, estimate $0.00 at list price, fits',
    )
  })

  it('notes the assumed flagged share in a dry estimate with review flagged', async () => {
    const estimate = { requests: 3, inputTokens: 300, outputTokens: 30, costUsd: 0, paidEquivalentUsd: 0.001, model: 'google/gemini-test' }
    mockLoadConfig.mockResolvedValue({ ai: { provider: 'google', review: 'flagged' } } as LexaflowConfig)
    mockCreateEngine.mockReturnValue(mockEngine({
      translate: vi.fn(async () => successResult({ estimate: { perLocale: { de: estimate }, total: estimate } })),
    }))

    expect(await translateHandler({ dry: true })).toBe(0)
    expect(loggerLog).toHaveBeenCalledWith('Review: flagged items only; the estimate assumes 10% of the items are flagged')
  })

  it('exit code 2 on validation error', async () => {
    mockLoadConfig.mockRejectedValue(configError('Invalid lexaflow config:\n  - adapter: Required'))

    const code = await translateHandler({})
    expect(code).toBe(2)
  })

  it('--watch calls engine.watch with translate options', async () => {
    const engine = mockEngine()
    mockCreateEngine.mockReturnValue(engine)

    const code = await translateHandler({ watch: true, dry: true })

    expect(engine.watch).toHaveBeenCalledWith(expect.objectContaining({ dry: true }))
    expect(engine.translate).not.toHaveBeenCalled()
    expect(code).toBe(0)
  })

  it('--provider passes adapter override', async () => {
    const engine = mockEngine()
    mockCreateEngine.mockReturnValue(engine)

    await translateHandler({ provider: 'custom' })

    expect(mockLoadConfig).toHaveBeenCalledWith({
      configFile: undefined,
      overrides: { adapter: 'custom' },
    })
  })

  it('--ai-provider and --ai-model reach loadLexaflowConfig', async () => {
    mockCreateEngine.mockReturnValue(mockEngine())

    await translateHandler({ provider: 'ai', aiProvider: 'anthropic', aiModel: 'claude-x' })

    expect(mockLoadConfig).toHaveBeenCalledWith({
      configFile: undefined,
      overrides: { adapter: 'ai' },
      aiProvider: 'anthropic',
      aiModel: 'claude-x',
    })
  })

  it('exits 2 with AI_PROVIDER_UNKNOWN for an unknown --ai-provider', async () => {
    const actual = await vi.importActual<typeof import('@bosdev/lexaflow-library')>('@bosdev/lexaflow-library')
    mockLoadConfig.mockImplementation(actual.loadLexaflowConfig)
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-cli-'))
    const configFile = join(dir, 'lexaflow.config.json')
    writeFileSync(configFile, JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      adapter: 'ai',
      ai: { provider: 'google', apiKey: 'k' },
    }))

    try {
      expect(await translateHandler({ config: configFile, aiProvider: 'nope' })).toBe(2)
      expect(loggerError).toHaveBeenCalledWith(expect.stringMatching(/^AI_PROVIDER_UNKNOWN: .*"nope"/))
      expect(mockCreateEngine).not.toHaveBeenCalled()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('shows the resolved provider and tier in the usage report', async () => {
    mockLoadConfig.mockResolvedValue({ ai: { provider: 'anthropic', tier: 'paid' } } as LexaflowConfig)
    const measured = {
      requests: 1,
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.001,
      paidEquivalentUsd: 0.001,
      model: 'claude-x',
    }
    mockCreateEngine.mockReturnValue(mockEngine({
      translate: vi.fn(async () => successResult({ usage: { perLocale: { de: measured }, total: measured } })),
    }))

    await translateHandler({ aiProvider: 'anthropic' })

    expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining('Usage (anthropic/claude-x, tier: paid)'))
  })

  describe('subscription run without price data and --max-cost', () => {
    const row = {
      requests: 1,
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0,
      paidEquivalentUsd: null,
      model: 'claude-future',
      billing: 'subscription' as const,
    }

    function cliOutput(): string[] {
      return [...loggerLog.mock.calls, ...loggerWarn.mock.calls, ...loggerError.mock.calls].map(call => String(call[0]))
    }

    beforeEach(() => {
      mockLoadConfig.mockResolvedValue({ ai: { provider: 'claude-code' } } as LexaflowConfig)
    })

    it('reports tier: subscription and adds no budget line to a real run', async () => {
      mockCreateEngine.mockReturnValue(mockEngine({
        translate: vi.fn(async () => successResult({ usage: { perLocale: { de: row }, total: row } })),
      }))

      await translateHandler({ maxCost: '1' })

      expect(cliOutput()).toContainEqual(expect.stringContaining('Usage (claude-code/claude-future, tier: subscription)'))
      expect(cliOutput().filter(line => /Budget|maxCost|not applied/.test(line))).toEqual([])
    })

    it('adds no second notice to a dry run', async () => {
      mockCreateEngine.mockReturnValue(mockEngine({
        translate: vi.fn(async () => successResult({ pending: 1, estimate: { perLocale: { de: row }, total: row } })),
      }))

      await translateHandler({ dry: true, maxCost: '1' })

      expect(cliOutput()).toContainEqual(expect.stringContaining('Estimate (claude-code/claude-future, tier: subscription)'))
      expect(cliOutput().filter(line => /Budget|maxCost|not applied/.test(line))).toEqual([])
    })
  })

  it('exit code 1 in CI mode with errors', async () => {
    const engine = mockEngine({
      translate: vi.fn(async () =>
        successResult({
          errors: [{ key: 'nav.home', locale: 'de', error: 'interpolation mismatch' }],
        }),
      ),
    })
    mockCreateEngine.mockReturnValue(engine)

    const code = await translateHandler({ ci: true })
    expect(code).toBe(1)
  })

  it('--check exits 3 when translations are pending and 0 when none are', async () => {
    const engine = mockEngine({ translate: vi.fn(async () => successResult({ translated: 0, pending: 4 })) })
    mockCreateEngine.mockReturnValue(engine)

    expect(await translateHandler({ check: true })).toBe(3)
    expect(engine.translate).toHaveBeenCalledWith(expect.objectContaining({ check: true }))
    expect(loggerError).toHaveBeenCalledWith('Check failed: 4 translation(s) pending')

    mockCreateEngine.mockReturnValue(mockEngine({ translate: vi.fn(async () => successResult({ translated: 0 })) }))
    expect(await translateHandler({ check: true })).toBe(0)
  })

  it('--non-interactive translates normally and passes no check or ci flag', async () => {
    const engine = mockEngine()
    mockCreateEngine.mockReturnValue(engine)

    expect(await translateHandler({ nonInteractive: true })).toBe(0)
    const options = vi.mocked(engine.translate).mock.calls[0]![0]
    expect(options).not.toHaveProperty('check')
    expect(options?.ci).toBeUndefined()
  })

  it('exit code 3 on failed translations', async () => {
    const engine = mockEngine({
      translate: vi.fn(async () => successResult({ failed: 2 })),
    })
    mockCreateEngine.mockReturnValue(engine)

    const code = await translateHandler({})
    expect(code).toBe(3)
  })

  it('passes a valid --max-cost to the engine', async () => {
    const engine = mockEngine()
    mockCreateEngine.mockReturnValue(engine)

    await translateHandler({ maxCost: '2.5' })

    expect(engine.translate).toHaveBeenCalledWith(expect.objectContaining({ maxCost: 2.5 }))
  })

  it.each([
    {
      name: 'exceeds the budget',
      costUsd: 1.4,
      message: 'Estimate $1.40 exceeds budget $1.00; nothing sent',
    },
    {
      name: 'has no price',
      costUsd: null,
      message: 'Cannot enforce maxCost: no price data for google/test-model',
    },
  ])('returns exit code 4 when a dry estimate $name', async ({ costUsd, message }) => {
    const estimate = {
      requests: 1,
      inputTokens: 10,
      outputTokens: 3,
      costUsd,
      paidEquivalentUsd: costUsd,
      model: 'google/test-model',
    }
    const engine = mockEngine({
      translate: vi.fn(async () => successResult({
        estimate: { perLocale: { de: estimate }, total: estimate },
        stopped: { reason: 'budget', message, pending: 1 },
      })),
    })
    mockCreateEngine.mockReturnValue(engine)

    expect(await translateHandler({ dry: true, maxCost: '1' })).toBe(4)
  })

  it.each(['abc', '0', '-1', 'Infinity'])('returns exit code 2 for invalid --max-cost %s', async (maxCost) => {
    const code = await translateHandler({ maxCost })

    expect(code).toBe(2)
    expect(mockLoadConfig).not.toHaveBeenCalled()
  })

  it('gives a stopped result precedence over failures and CI errors', async () => {
    const engine = mockEngine({
      translate: vi.fn(async () => successResult({
        failed: 2,
        errors: [{ key: 'nav.home', locale: 'de', error: 'failed' }],
        stopped: { reason: 'quota', message: 'Quota exhausted', pending: 3 },
      })),
    })
    mockCreateEngine.mockReturnValue(engine)

    expect(await translateHandler({ ci: true })).toBe(4)
  })

  it('returns exit code 4 for a thrown RunStoppedError', async () => {
    const error = new Error('CI mode: run stopped')
    error.name = 'RunStoppedError'
    Reflect.set(error, 'result', successResult({
      stopped: { reason: 'budget', message: 'Budget reached', pending: 3 },
    }))
    const engine = mockEngine({ translate: vi.fn(async () => { throw error }) })
    mockCreateEngine.mockReturnValue(engine)

    expect(await translateHandler({ ci: true })).toBe(4)
  })

  it('returns exit code 3 for another thrown error', async () => {
    const engine = mockEngine({ translate: vi.fn(async () => { throw new Error('provider failed') }) })
    mockCreateEngine.mockReturnValue(engine)

    expect(await translateHandler({})).toBe(3)
  })
})

async function expectDeferredAdapter(message: RegExp): Promise<void> {
  const config = mockCreateEngine.mock.calls.at(-1)![0]
  const adapter = config?.adapter
  if (adapter === undefined || typeof adapter === 'string') throw new Error('expected a deferred adapter object')
  expect(adapter.name).toBe('ai')
  expect(adapter.capabilities).toMatchObject({ pluralGeneration: true })
  await expect(adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'de', texts: [] })).rejects.toThrow(message)
}

describe('translateHandler provider picker', () => {
  const detections: ProviderDetection[] = [
    { provider: 'claude-code', kind: 'subscription', label: 'Claude subscription', state: 'ready' },
  ]
  const ttyState = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY }

  function setTty(stdin: boolean, stdout: boolean): void {
    Object.defineProperty(process.stdin, 'isTTY', { value: stdin, configurable: true })
    Object.defineProperty(process.stdout, 'isTTY', { value: stdout, configurable: true })
  }

  async function unresolvedLoader(options: LoadConfigOptions = {}): Promise<LexaflowConfig> {
    if (options.requireAiProvider === false) return { adapter: 'ai', ai: {} } as LexaflowConfig
    const picked = await options.onUnresolvedAiProvider?.(detections, { configDir: '/project/config' })
    if (picked === undefined) throw configError('AI_PROVIDER_UNRESOLVED: no AI provider selected.')
    return { adapter: 'ai', ai: { provider: picked } } as LexaflowConfig
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockLoadConfig.mockImplementation(unresolvedLoader)
  })

  afterEach(() => {
    setTty(ttyState.stdin, ttyState.stdout)
  })

  it('shows the picker in a TTY and continues with the chosen provider', async () => {
    setTty(true, true)
    pickAiProvider.mockResolvedValue('claude-code')
    const engine = mockEngine()
    mockCreateEngine.mockReturnValue(engine)

    expect(await translateHandler({ dry: true })).toBe(0)
    expect(pickAiProvider).toHaveBeenCalledWith(detections, { cwd: '/project/config' })
    expect(mockCreateEngine).toHaveBeenCalledWith(expect.objectContaining({ ai: { provider: 'claude-code' } }))
    expect(engine.translate).toHaveBeenCalled()
  })

  it.each([
    ['stdin is not a TTY', false, true],
    ['stdout is not a TTY', true, false],
  ])('defers AI_PROVIDER_UNRESOLVED to the first request when %s', async (_name, stdin, stdout) => {
    setTty(stdin, stdout)
    mockCreateEngine.mockReturnValue(mockEngine())

    expect(await translateHandler({})).toBe(0)
    expect(mockLoadConfig.mock.calls[0]![0]).not.toHaveProperty('onUnresolvedAiProvider')
    expect(mockLoadConfig.mock.calls[1]![0]).toMatchObject({ requireAiProvider: false })
    expect(pickAiProvider).not.toHaveBeenCalled()
    await expectDeferredAdapter(/^AI_PROVIDER_UNRESOLVED/)
  })

  it.each([
    ['--ci', { ci: true }],
    ['--non-interactive', { nonInteractive: true }],
    ['--check', { check: true }],
  ])('never shows the picker with %s, even in a TTY', async (_name, opts: TranslateCliOptions) => {
    setTty(true, true)
    mockCreateEngine.mockReturnValue(mockEngine())

    expect(await translateHandler(opts)).toBe(0)
    expect(pickAiProvider).not.toHaveBeenCalled()
    for (const [options] of mockLoadConfig.mock.calls) expect(options).not.toHaveProperty('onUnresolvedAiProvider')
  })

  it('--check loads the config without a provider or key', async () => {
    mockCreateEngine.mockReturnValue(mockEngine())

    expect(await translateHandler({ check: true })).toBe(0)
    expect(mockLoadConfig).toHaveBeenCalledTimes(1)
    expect(mockLoadConfig.mock.calls[0]![0]).toMatchObject({ requireAiProvider: false })
  })

  it('defers AI_KEY_MISSING too, but not other config errors', async () => {
    mockLoadConfig.mockImplementation(async (options: LoadConfigOptions = {}) => {
      if (options.requireAiProvider === false) return { adapter: 'ai', ai: {} } as LexaflowConfig
      throw configError('AI_KEY_MISSING: no API key for provider "anthropic"')
    })
    mockCreateEngine.mockReturnValue(mockEngine())
    expect(await translateHandler({})).toBe(0)
    await expectDeferredAdapter(/^AI_KEY_MISSING/)

    mockLoadConfig.mockRejectedValue(configError('Invalid config: sourceLocale: Required'))
    expect(await translateHandler({})).toBe(2)
  })

  it('exits 130 when the picker is cancelled', async () => {
    setTty(true, true)
    pickAiProvider.mockResolvedValue(undefined)
    const engine = mockEngine()
    mockCreateEngine.mockReturnValue(engine)

    expect(await translateHandler({})).toBe(130)
    expect(engine.translate).not.toHaveBeenCalled()
    expect(loggerError).not.toHaveBeenCalled()
  })

  it('picks before the watcher starts in watch mode', async () => {
    setTty(true, true)
    const order: string[] = []
    pickAiProvider.mockImplementation(async () => {
      order.push('picker')
      return 'claude-code'
    })
    const engine = mockEngine({ watch: vi.fn(async () => { order.push('watch') }) })
    mockCreateEngine.mockReturnValue(engine)

    expect(await translateHandler({ watch: true })).toBe(0)
    expect(order).toEqual(['picker', 'watch'])
  })
})
