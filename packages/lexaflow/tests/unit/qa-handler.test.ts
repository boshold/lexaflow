import { z } from 'zod'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LexaflowEngine, QaFinding, QaOptions, QaResult } from '@bosdev/lexaflow-library'

const loggerLog = vi.hoisted(() => vi.fn())
const loggerError = vi.hoisted(() => vi.fn())

vi.mock('@bosdev/lexaflow-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bosdev/lexaflow-library')>()
  return {
    QA_CHECKS: actual.QA_CHECKS,
    resolveConfig: actual.resolveConfig,
    leftoverWordCounts: actual.leftoverWordCounts,
    newQaFindings: actual.newQaFindings,
    parseQaBaseline: actual.parseQaBaseline,
    serializeQaBaseline: actual.serializeQaBaseline,
    createEngine: vi.fn(),
    loadLexaflowConfig: vi.fn(),
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: loggerError, debug: vi.fn(), log: loggerLog })),
  }
})

import { createEngine, loadLexaflowConfig, resolveConfig } from '@bosdev/lexaflow-library'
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

const warningsOnly: QaResult = { findings: [finding({})], checked: { es: 3 }, missing: { es: 1 }, errors: 0, warnings: 1, infos: 0, reviewed: 0 }
const withError: QaResult = {
  findings: [finding({ check: 'placeholders', severity: 'error', message: 'placeholder {name} missing', key: 'greeting' }), finding({})],
  checked: { es: 3 },
  missing: { es: 0 },
  errors: 1,
  warnings: 1,
  infos: 0,
  reviewed: 0,
}

function manyWarnings(count: number): QaResult {
  const findings = Array.from({ length: count }, (_, index) => finding({
    locale: index % 2 === 0 ? 'es' : 'fr',
    key: `orders.item${index}`,
    id: `admin::orders.item${index}::::`,
    target: `Lista ${index}`,
  }))
  return { findings, checked: { es: count, fr: count }, missing: { es: 0, fr: 0 }, errors: 0, warnings: count, infos: 0, reviewed: 0 }
}

const testDirs: string[] = []

function tempFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-qa-cli-'))
  testDirs.push(dir)
  return join(dir, name)
}

describe('qaHandler', () => {
  afterEach(() => {
    for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mockLoadConfig.mockResolvedValue(resolveConfig({
      sourceLocale: 'de',
      targetLocales: ['es', 'fr'],
      sourceFiles: ['i18n/de.json'],
      outputFormat: 'i18next',
      adapter: 'ai',
      ai: { provider: 'google', apiKey: 'not-a-real-key' },
    }))
  })

  it('loads the config without a provider and passes locales and keys', async () => {
    const engine = engineReturning(warningsOnly)
    expect(await qaHandler({ locales: 'es, fr', keys: 'orders.*', config: 'custom.ts' })).toBe(0)
    expect(mockLoadConfig).toHaveBeenCalledWith({ configFile: 'custom.ts', requireAiProvider: false })
    expect(engine.qa).toHaveBeenCalledWith({ locales: ['es', 'fr'], keys: 'orders.*' })
  })

  it('prints a locale x check summary, findings grouped by check and totals; exits 1 on errors', async () => {
    engineReturning(withError)
    expect(await qaHandler({})).toBe(1)
    const lines = loggerLog.mock.calls.map(([line]) => String(line))
    expect(lines.slice(0, 4)).toEqual([
      '        placeholders  glossary',
      'es                 1         1',
      'Total              1         1',
      '',
    ])
    expect(lines[4]).toBe('placeholders (error, 1)')
    expect(lines[5]).toBe('  [es] admin::greeting: placeholder {name} missing')
    expect(lines).toContain('glossary (warning, 1)')
    expect(lines.at(-1)).toBe('QA: 3 value(s) checked, 0 without output, 1 error(s), 1 warning(s), 0 info')
  })

  it('lists at most 20 findings per check by default, --limit and --all change it', async () => {
    engineReturning(manyWarnings(25))
    expect(await qaHandler({})).toBe(0)
    let lines = loggerLog.mock.calls.map(([line]) => String(line))
    expect(lines.filter(line => line.startsWith('  [')).length).toBe(20)
    expect(lines).toContain('  ... 5 more (--all lists them)')
    expect(lines.slice(0, 4)).toEqual(['        glossary', 'es            13', 'fr            12', 'Total         25'])

    loggerLog.mockClear()
    await qaHandler({ limit: '3' })
    lines = loggerLog.mock.calls.map(([line]) => String(line))
    expect(lines.filter(line => line.startsWith('  [')).length).toBe(3)
    expect(lines).toContain('  ... 22 more (--all lists them)')

    loggerLog.mockClear()
    await qaHandler({ all: true })
    lines = loggerLog.mock.calls.map(([line]) => String(line))
    expect(lines.filter(line => line.startsWith('  [')).length).toBe(25)
    expect(lines.some(line => line.includes('more (--all'))).toBe(false)

    expect(await qaHandler({ limit: 'many' })).toBe(2)
  })

  it('writes a sorted baseline and fails only on findings that are not in it', async () => {
    const file = tempFile('qa-baseline.txt')
    engineReturning(manyWarnings(3))
    expect(await qaHandler({ writeBaseline: file })).toBe(0)
    const content = readFileSync(file, 'utf8')
    const lines = content.trimEnd().split('\n')
    expect(lines).toHaveLength(3)
    expect([...lines].sort()).toEqual(lines)
    expect(lines[0]).toMatch(/^es\tglossary\t[0-9a-f]{12}\tadmin::orders\.item0::::$/)

    engineReturning(manyWarnings(3))
    expect(await qaHandler({ baseline: file })).toBe(0)
    expect(loggerLog).toHaveBeenCalledWith('Baseline: 0 new finding(s), 3 known')

    loggerLog.mockClear()
    engineReturning(manyWarnings(4))
    expect(await qaHandler({ baseline: file })).toBe(1)
    expect(loggerLog).toHaveBeenCalledWith('Baseline: 1 new finding(s), 3 known')
    expect(loggerLog).toHaveBeenCalledWith('  [fr] admin::orders.item3: "invoice" should be "factura"')

    // A changed target is a new finding
    const changed = manyWarnings(3)
    changed.findings[0] = { ...changed.findings[0]!, target: 'Lista nueva' }
    engineReturning(changed)
    expect(await qaHandler({ baseline: file })).toBe(1)
  })

  it('ignores new info findings with a baseline and exits 2 for a missing baseline file', async () => {
    const file = tempFile('qa-baseline.txt')
    writeFileSync(file, '')
    engineReturning({ ...warningsOnly, findings: [finding({ check: 'length', severity: 'info' })], warnings: 0, infos: 1 })
    expect(await qaHandler({ baseline: file })).toBe(0)
    expect(await qaHandler({ baseline: tempFile('missing.txt') })).toBe(2)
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

  it('--json with --baseline adds the new findings; --write-baseline exits 0 with --json', async () => {
    const file = tempFile('qa-baseline.txt')
    engineReturning(manyWarnings(2))
    expect(await qaHandler({ writeBaseline: file })).toBe(0)

    engineReturning(manyWarnings(3))
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    expect(await qaHandler({ json: true, baseline: file })).toBe(1)
    const parsed = z.object({ findings: z.array(z.object({ key: z.string() })), newFindings: z.array(z.object({ key: z.string() })) })
      .parse(JSON.parse(String(write.mock.calls[0]![0])))
    expect(parsed.findings).toHaveLength(3)
    expect(parsed.newFindings.map(item => item.key)).toEqual(['orders.item2'])

    engineReturning(withError)
    expect(await qaHandler({ json: true, writeBaseline: tempFile('other.txt') })).toBe(0)
    write.mockRestore()
  })

  it('lists the most frequent leftover words after the summary, only with leftover findings', async () => {
    const leftover = (locale: string, key: string, words: string[]): QaFinding => finding({
      locale, key, id: `admin::${key}::::`, check: 'leftover', severity: 'info', message: `source-language words: ${words.join(', ')}`, words,
    })
    const findings = [leftover('es', 'a', ['Lieferung']), leftover('fr', 'b', ['Lieferungen', 'Gabel']), leftover('es', 'c', ['Gabel'])]
    engineReturning({ ...warningsOnly, findings, warnings: 0, infos: 3 })
    expect(await qaHandler({})).toBe(0)
    const lines = loggerLog.mock.calls.map(([line]) => String(line))
    const start = lines.indexOf('Most frequent leftover words (add a glossary term or a qa.leftover.ignore entry):')
    expect(start).toBeGreaterThan(0)
    expect(lines.slice(start + 1, start + 4)).toEqual([
      '  word       findings  locales',
      '  Gabel             2  es, fr',
      '  Lieferung         2  es, fr',
    ])

    loggerLog.mockClear()
    engineReturning(warningsOnly)
    await qaHandler({})
    expect(loggerLog.mock.calls.flat().some(line => String(line).startsWith('Most frequent leftover words'))).toBe(false)

    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    engineReturning({ ...warningsOnly, findings, warnings: 0, infos: 3 })
    await qaHandler({ json: true })
    const parsed = z.object({ leftoverWords: z.array(z.object({ word: z.string(), findings: z.number(), locales: z.array(z.string()) })) })
      .parse(JSON.parse(String(write.mock.calls[0]![0])))
    expect(parsed.leftoverWords).toEqual([
      { word: 'Gabel', findings: 2, locales: ['es', 'fr'] },
      { word: 'Lieferung', findings: 2, locales: ['es', 'fr'] },
    ])
    write.mockRestore()
  })

  it('counts only new leftover findings with --baseline', async () => {
    const file = tempFile('qa-baseline.txt')
    const known = finding({ key: 'a', id: 'admin::a::::', check: 'leftover', severity: 'info', target: 'Abrir Kran', words: ['Kran'] })
    engineReturning({ ...warningsOnly, findings: [known], warnings: 0, infos: 1 })
    expect(await qaHandler({ writeBaseline: file })).toBe(0)

    const added = finding({ key: 'b', id: 'admin::b::::', check: 'leftover', severity: 'info', target: 'Abrir Gabel', words: ['Gabel'] })
    engineReturning({ ...warningsOnly, findings: [known, added], warnings: 0, infos: 2 })
    loggerLog.mockClear()
    expect(await qaHandler({ baseline: file })).toBe(0)
    const lines = loggerLog.mock.calls.map(([line]) => String(line))
    expect(lines).toContain('  Gabel         1  es')
    expect(lines.some(line => line.includes('Kran '))).toBe(false)
  })

  it('hides findings accepted by review, counts them and lists them with --include-reviewed; --json keeps them', async () => {
    const accepted = finding({ key: 'orders.list', id: 'admin::orders.list::::', target: 'Listado de cuentas', reviewed: true })
    const result: QaResult = { ...withError, findings: [...withError.findings, accepted], reviewed: 1 }
    engineReturning(result)
    expect(await qaHandler({})).toBe(1)
    let lines = loggerLog.mock.calls.map(([line]) => String(line))
    expect(lines).toContain('glossary (warning, 1)')
    expect(lines).toContain('placeholders (error, 1)')
    expect(lines.some(line => line.includes('orders.list'))).toBe(false)
    expect(lines.at(-1)).toBe('1 finding(s) accepted by review (show with --include-reviewed)')

    loggerLog.mockClear()
    expect(await qaHandler({ includeReviewed: true })).toBe(1)
    lines = loggerLog.mock.calls.map(([line]) => String(line))
    expect(lines).toContain('glossary (warning, 2)')
    expect(lines).toContain('  [es] admin::orders.list: "invoice" should be "factura"')

    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    await qaHandler({ json: true })
    const parsed = z.object({ reviewed: z.number(), findings: z.array(z.object({ reviewed: z.boolean().optional() })) })
      .parse(JSON.parse(String(stdout.mock.calls[0]![0])))
    stdout.mockRestore()
    expect(parsed.reviewed).toBe(1)
    expect(parsed.findings.filter(item => item.reviewed)).toHaveLength(1)
  })

  it('exits 0 with a baseline when the only new findings are accepted by review', async () => {
    const file = tempFile('baseline.json')
    engineReturning({ ...warningsOnly, findings: [], warnings: 0 })
    await qaHandler({ writeBaseline: file })
    engineReturning({ ...warningsOnly, findings: [finding({ reviewed: true })], warnings: 0, reviewed: 1 })
    expect(await qaHandler({ baseline: file })).toBe(0)
  })

  it('exits 2 for a usage error', async () => {
    const error = new Error('qa: not a target locale: xx')
    error.name = 'UsageError'
    mockCreateEngine.mockReturnValue({ ...engineReturning(warningsOnly), qa: vi.fn(async () => { throw error }) })
    expect(await qaHandler({ locales: 'xx' })).toBe(2)
    expect(loggerError).toHaveBeenCalledWith('qa: not a target locale: xx')
  })
})
