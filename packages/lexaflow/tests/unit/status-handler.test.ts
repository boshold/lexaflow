import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { LexaflowConfig, LexaflowEngine, StatusResult } from '@bosdev/lexaflow-library'

vi.mock('@bosdev/lexaflow-library', () => ({
  createEngine: vi.fn(),
  loadLexaflowConfig: vi.fn(),
  createLogger: vi.fn(() => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  })),
}))

import { createEngine, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import { statusHandler } from '../../src/cli/commands/status.js'

const mockLoadConfig = vi.mocked(loadLexaflowConfig)
const mockCreateEngine = vi.mocked(createEngine)

function mockEngine(statusResult: StatusResult): LexaflowEngine {
  return {
    translate: vi.fn(async () => ({ translated: 0, pending: 0, skipped: 0, failed: 0, errors: [], duration: 0 })),
    validate: vi.fn(async () => ({ isValid: true, errors: [], warnings: [] })),
    status: vi.fn(async () => statusResult),
    watch: vi.fn(async () => {}),
    stopWatch: vi.fn(),
  }
}

const sampleStatus: StatusResult = {
  totalKeys: 10,
  locales: [
    { locale: 'de', translated: 8, missing: 1, outdated: 1, coverage: 80 },
    { locale: 'fr', translated: 5, missing: 3, outdated: 2, coverage: 50 },
  ],
}

function configError(message: string): Error {
  const error = new Error(message)
  error.name = 'ConfigError'
  return error
}

describe('statusHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLoadConfig.mockResolvedValue({} as LexaflowConfig)
  })

  it('calls engine.status and returns 0', async () => {
    const engine = mockEngine(sampleStatus)
    mockCreateEngine.mockReturnValue(engine)

    const code = await statusHandler({})

    expect(engine.status).toHaveBeenCalled()
    expect(code).toBe(0)
  })

  it('loads the config without requiring an AI provider', async () => {
    mockCreateEngine.mockReturnValue(mockEngine(sampleStatus))

    await statusHandler({ config: 'custom.json' })

    expect(mockLoadConfig).toHaveBeenCalledWith({ configFile: 'custom.json', requireAiProvider: false })
  })

  it('--locales passes the trimmed locale list to engine.status', async () => {
    const engine = mockEngine(sampleStatus)
    mockCreateEngine.mockReturnValue(engine)

    expect(await statusHandler({ locales: 'de, fr' })).toBe(0)
    expect(engine.status).toHaveBeenCalledWith({ locales: ['de', 'fr'] })

    await statusHandler({})
    expect(engine.status).toHaveBeenLastCalledWith(undefined)
  })

  it('--json outputs JSON to stdout', async () => {
    const engine = mockEngine(sampleStatus)
    mockCreateEngine.mockReturnValue(engine)
    const writeSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)

    const code = await statusHandler({ json: true })

    expect(code).toBe(0)
    expect(writeSpy).toHaveBeenCalledWith(JSON.stringify(sampleStatus, null, 2) + '\n')
    writeSpy.mockRestore()
  })

  it('returns exit code 2 on config error', async () => {
    mockLoadConfig.mockRejectedValue(configError('Invalid lexaflow config:\n  - adapter: Required'))

    const code = await statusHandler({})
    expect(code).toBe(2)
  })
})
