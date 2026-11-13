import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LexaflowConfig, LexaflowEngine, QaFinding, QaOptions, QaResult } from '@bosdev/lexaflow-library'

const loggerLog = vi.hoisted(() => vi.fn())
const loggerError = vi.hoisted(() => vi.fn())

vi.mock('@bosdev/lexaflow-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bosdev/lexaflow-library')>()
  return {
    QA_CHECKS: actual.QA_CHECKS,
    createEngine: vi.fn(),
    loadLexaflowConfig: vi.fn(),
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: loggerError, debug: vi.fn(), log: loggerLog })),
  }
})

import { createEngine, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import { qaHandler } from '../../src/cli/commands/qa.js'

const mockLoadConfig = vi.mocked(loadLexaflowConfig)
const mockCreateEngine = vi.mocked(createEngine)

function finding(overrides: Partial<QaFinding>): QaFinding {
  return {
    locale: 'es',
    namespace: 'admin',
    key: 'orders.title',
    id: 'admin::orders.title::::',
    check: 'glossary',
    severity: 'warning',
    message: '"invoice" should be "factura"',
    source: 'Invoice list',
    target: 'Lista de cuentas',
    ...overrides,
  }
}

function engineReturning(result: QaResult): LexaflowEngine & { qa: ReturnType<typeof vi.fn> } {
  const engine = {
    translate: vi.fn(),
    validate: vi.fn(),
    status: vi.fn(),
    adopt: vi.fn(),
    mergeLocks: vi.fn(),
    suggestGlossary: vi.fn(),
    watch: vi.fn(),
    stopWatch: vi.fn(),
    qa: vi.fn(async (_options?: QaOptions) => result),
  }
  mockCreateEngine.mockReturnValue(engine)
  return engine
}

const warningsOnly: QaResult = { findings: [finding({})], checked: { es: 3 }, missing: { es: 1 }, errors: 0, warnings: 1 }
const withError: QaResult = {
  findings: [finding({ check: 'placeholders', severity: 'error', message: 'placeholder {name} missing', key: 'greeting' }), finding({})],
  checked: { es: 3 },
  missing: { es: 0 },
  errors: 1,
  warnings: 1,
}

describe('qaHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLoadConfig.mockResolvedValue({ adapter: 'ai' } as LexaflowConfig)
  })

  it('loads the config without a provider and passes locales and keys', async () => {
    const engine = engineReturning(warningsOnly)
    expect(await qaHandler({ locales: 'es, fr', keys: 'orders.*', config: 'custom.ts' })).toBe(0)
    expect(mockLoadConfig).toHaveBeenCalledWith({ configFile: 'custom.ts', requireAiProvider: false })
    expect(engine.qa).toHaveBeenCalledWith({ locales: ['es', 'fr'], keys: 'orders.*' })
  })

  it('prints findings grouped by check and a summary; exits 1 on errors', async () => {
    engineReturning(withError)
    expect(await qaHandler({})).toBe(1)
    const lines = loggerLog.mock.calls.map(([line]) => String(line))
    expect(lines[0]).toBe('placeholders (error, 1)')
    expect(lines[1]).toBe('  [es] admin::greeting: placeholder {name} missing')
    expect(lines).toContain('glossary (warning, 1)')
    expect(lines.at(-1)).toBe('QA: 3 value(s) checked, 0 without output, 1 error(s), 1 warning(s)')
  })

  it('--json writes the result with namespace, key and locale per finding', async () => {
    engineReturning(warningsOnly)
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    expect(await qaHandler({ json: true })).toBe(0)
    const parsed: unknown = JSON.parse(String(write.mock.calls[0]![0]))
    expect(parsed).toMatchObject({ findings: [{ locale: 'es', namespace: 'admin', key: 'orders.title', check: 'glossary', severity: 'warning' }] })
    write.mockRestore()

    engineReturning(withError)
    const writeError = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    expect(await qaHandler({ json: true })).toBe(1)
    writeError.mockRestore()
  })

  it('exits 2 for a usage error', async () => {
    const error = new Error('qa: not a target locale: xx')
    error.name = 'UsageError'
    mockCreateEngine.mockReturnValue({ ...engineReturning(warningsOnly), qa: vi.fn(async () => { throw error }) })
    expect(await qaHandler({ locales: 'xx' })).toBe(2)
    expect(loggerError).toHaveBeenCalledWith('qa: not a target locale: xx')
  })
})
