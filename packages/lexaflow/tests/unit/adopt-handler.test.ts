import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AdoptResult, LexaflowConfig, LexaflowEngine } from '@bosdev/lexaflow-library'

const logger = vi.hoisted(() => ({ log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))

vi.mock('@bosdev/lexaflow-library', () => ({
  createEngine: vi.fn(),
  loadLexaflowConfig: vi.fn(),
  createLogger: vi.fn(() => logger),
}))

import { createEngine, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import { adoptHandler } from '../../src/cli/commands/adopt.js'

const mockLoadConfig = vi.mocked(loadLexaflowConfig)
const mockCreateEngine = vi.mocked(createEngine)

function mockEngine(adopt: LexaflowEngine['adopt']): LexaflowEngine {
  return {
    translate: vi.fn(),
    validate: vi.fn(),
    status: vi.fn(),
    adopt: vi.fn(adopt),
    watch: vi.fn(),
    stopWatch: vi.fn(),
  }
}

const sampleResult: AdoptResult = {
  locales: [{ locale: 'en', adopted: 3, handEdited: 0, unchanged: 10, missing: 1 }],
  cleared: 2,
  written: true,
}

describe('adoptHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLoadConfig.mockResolvedValue({} as LexaflowConfig)
  })

  it('adopts the given locales without requiring an AI provider', async () => {
    const engine = mockEngine(async () => sampleResult)
    mockCreateEngine.mockReturnValue(engine)

    const code = await adoptHandler({ locales: 'en, fr', config: 'custom.config.ts' })

    expect(code).toBe(0)
    expect(mockLoadConfig).toHaveBeenCalledWith({ configFile: 'custom.config.ts', requireAiProvider: false })
    expect(engine.adopt).toHaveBeenCalledWith({ locales: ['en', 'fr'], dry: undefined })
    expect(logger.log).toHaveBeenCalledWith('en: 3 adopted, 10 unchanged, 1 missing')
    expect(logger.log).toHaveBeenCalledWith('2 target(s) of other locales reset because the source changed')
  })

  it('passes --dry and says that nothing was written', async () => {
    const engine = mockEngine(async () => ({ ...sampleResult, cleared: 0, written: false }))
    mockCreateEngine.mockReturnValue(engine)

    const code = await adoptHandler({ locales: 'en', dry: true })

    expect(code).toBe(0)
    expect(engine.adopt).toHaveBeenCalledWith({ locales: ['en'], dry: true })
    expect(logger.log).toHaveBeenCalledWith('Dry run: lock not written')
  })

  it('returns 2 for an empty locale list', async () => {
    expect(await adoptHandler({ locales: ' , ' })).toBe(2)
    expect(mockCreateEngine).not.toHaveBeenCalled()
  })

  it('returns 2 when --locales is missing', async () => {
    expect(await adoptHandler({})).toBe(2)
    expect(logger.error).toHaveBeenCalledWith('Required: --locales <list>')
    expect(mockCreateEngine).not.toHaveBeenCalled()
  })

  it('returns 2 with one line for usage errors such as the source locale', async () => {
    const error = new Error('adopt: "de" is the source locale; pass target locales only')
    error.name = 'UsageError'
    mockCreateEngine.mockReturnValue(mockEngine(async () => {
      throw error
    }))

    expect(await adoptHandler({ locales: 'de' })).toBe(2)
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(error.message)
  })

  it('returns 2 with the message for an unreadable lock file', async () => {
    const error = new Error('Lock file /tmp/lock.json contains unresolved merge conflict markers (line 3).')
    error.name = 'LockFileError'
    mockCreateEngine.mockReturnValue(mockEngine(async () => {
      throw error
    }))

    expect(await adoptHandler({ locales: 'en' })).toBe(2)
    expect(logger.error).toHaveBeenCalledWith(error.message)
  })

  it('passes --reset-lock and reports hand edits', async () => {
    const engine = mockEngine(async () => ({
      ...sampleResult,
      locales: [{ locale: 'en', adopted: 3, handEdited: 2, unchanged: 10, missing: 1 }],
    }))
    mockCreateEngine.mockReturnValue(engine)

    expect(await adoptHandler({ locales: 'en', resetLock: true })).toBe(0)
    expect(engine.adopt).toHaveBeenCalledWith({ locales: ['en'], dry: undefined, resetLock: true })
    expect(logger.log).toHaveBeenCalledWith('en: 3 adopted (2 hand edit(s), kept by translate --force), 10 unchanged, 1 missing')
  })

  it('returns 2 on ConfigError', async () => {
    const error = new Error('bad config')
    error.name = 'ConfigError'
    mockLoadConfig.mockRejectedValue(error)

    expect(await adoptHandler({ locales: 'en' })).toBe(2)
  })

  it('returns 3 when adopt fails', async () => {
    mockCreateEngine.mockReturnValue(mockEngine(async () => {
      throw new Error('boom')
    }))

    expect(await adoptHandler({ locales: 'en' })).toBe(3)
  })
})
