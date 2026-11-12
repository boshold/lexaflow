import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { LexaflowConfig, LexaflowEngine, ValidationResult } from '@bosdev/lexaflow-library'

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
import { validateHandler } from '../../src/cli/commands/validate.js'

const mockLoadConfig = vi.mocked(loadLexaflowConfig)
const mockCreateEngine = vi.mocked(createEngine)

function mockEngine(validateResult: ValidationResult): LexaflowEngine {
  return {
    translate: vi.fn(async () => ({ translated: 0, pending: 0, skipped: 0, failed: 0, errors: [], duration: 0 })),
    validate: vi.fn(async () => validateResult),
    status: vi.fn(async () => ({ locales: [], totalKeys: 0 })),
    watch: vi.fn(async () => {}),
    stopWatch: vi.fn(),
  }
}

function configError(message: string): Error {
  const error = new Error(message)
  error.name = 'ConfigError'
  return error
}

describe('validateHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLoadConfig.mockResolvedValue({} as LexaflowConfig)
  })

  it('calls engine.validate and returns 0 when valid', async () => {
    const engine = mockEngine({ isValid: true, errors: [], warnings: [] })
    mockCreateEngine.mockReturnValue(engine)

    const code = await validateHandler({})

    expect(engine.validate).toHaveBeenCalled()
    expect(code).toBe(0)
  })

  it('loads the config without requiring an AI provider', async () => {
    mockCreateEngine.mockReturnValue(mockEngine({ isValid: true, errors: [], warnings: [] }))

    await validateHandler({})

    expect(mockLoadConfig).toHaveBeenCalledWith({ configFile: undefined, requireAiProvider: false })
  })

  it('returns exit code 2 when validation has errors', async () => {
    const engine = mockEngine({
      isValid: false,
      errors: [{ rule: 'key-collision', key: 'nav.home', message: 'Duplicate key' }],
      warnings: [],
    })
    mockCreateEngine.mockReturnValue(engine)

    const code = await validateHandler({})
    expect(code).toBe(2)
  })

  it('returns exit code 2 on config error', async () => {
    mockLoadConfig.mockRejectedValue(configError('Invalid lexaflow config:\n  - sourceFiles: Required'))

    const code = await validateHandler({})
    expect(code).toBe(2)
  })
})
