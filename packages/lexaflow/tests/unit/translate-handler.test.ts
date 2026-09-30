import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { LexaflowConfig, LexaflowEngine, TranslateResult } from '@bosdev/lexaflow-library'

const loggerLog = vi.hoisted(() => vi.fn())

vi.mock('@bosdev/lexaflow-library', () => ({
  createEngine: vi.fn(),
  loadLexaflowConfig: vi.fn(),
  createLogger: vi.fn(() => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    log: loggerLog,
  })),
}))

import { createEngine, loadLexaflowConfig } from '@bosdev/lexaflow-library'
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
