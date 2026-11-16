import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LexaflowConfig, LexaflowEngine, ReviewOptions, ReviewRunResult } from '@bosdev/lexaflow-library'

const loggerLog = vi.hoisted(() => vi.fn())
const loggerError = vi.hoisted(() => vi.fn())

vi.mock('@bosdev/lexaflow-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bosdev/lexaflow-library')>()
  return {
    ...actual,
    createEngine: vi.fn(actual.createEngine),
    loadLexaflowConfig: vi.fn(),
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: loggerError, debug: vi.fn(), log: loggerLog })),
  }
})

import { createEngine, loadLexaflowConfig, resolveConfig } from '@bosdev/lexaflow-library'
import { reviewHandler } from '../../src/cli/commands/review.js'

const mockLoadConfig = vi.mocked(loadLexaflowConfig)
const mockCreateEngine = vi.mocked(createEngine)
const dirs: string[] = []

function result(overrides: Partial<ReviewRunResult> = {}): ReviewRunResult {
  return {
    locales: [{
      locale: 'fr',
      selected: 3,
      toReview: 2,
      reviewed: 2,
      notSent: 0,
      corrected: 1,
      unchanged: 1,
      dropped: 0,
      failed: 0,
      skipped: { adopted: 1, pending: 0, drifted: 0, structural: 0, reviewed: 0 },
    }],
    correctedIds: { fr: ['app::orders.title::::'] },
    duration: 5,
    ...overrides,
  }
}

function engineReturning(value: ReviewRunResult): ReturnType<typeof vi.fn> {
  const review = vi.fn(async (_options?: ReviewOptions) => value)
  const engine: LexaflowEngine = {
    translate: vi.fn(),
    validate: vi.fn(),
    status: vi.fn(),
    adopt: vi.fn(),
    qa: vi.fn(),
    review,
    mergeLocks: vi.fn(),
    suggestGlossary: vi.fn(),
    watch: vi.fn(),
    stopWatch: vi.fn(),
  }
  mockCreateEngine.mockReturnValueOnce(engine)
  return review
}

beforeEach(() => {
  mockLoadConfig.mockResolvedValue(resolveConfig({ sourceLocale: 'de', targetLocales: ['fr'], sourceFiles: ['i18n/de.json'], outputFormat: 'i18next', adapter: 'ai', ai: { provider: 'google', apiKey: 'not-a-real-key' } }))
})

afterEach(() => {
  vi.clearAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('reviewHandler', () => {
  it('passes the options and prints counts per locale', async () => {
    const review = engineReturning(result())
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-review-handler-'))
    dirs.push(dir)
    const baseline = join(dir, 'baseline.txt')
    writeFileSync(baseline, 'fr\tglossary\tabc\tapp::orders.title::::\n')

    await expect(reviewHandler({ locales: 'fr', keys: 'orders.*', checks: 'glossary, leftover', baseline, maxCost: '0.5' })).resolves.toBe(0)

    expect(review).toHaveBeenCalledWith({
      locales: ['fr'],
      keys: 'orders.*',
      checks: ['glossary', 'leftover'],
      baseline: new Set(['fr\tglossary\tabc\tapp::orders.title::::']),
      maxCost: 0.5,
    })
    expect(loggerLog).toHaveBeenCalledWith('fr: 3 with findings, 2 reviewed, 1 corrected, 1 unchanged; skipped 1 adopted')
  })

  it('prints values skipped by the review memory and passes --recheck', async () => {
    const base = result().locales[0]!
    const review = engineReturning(result({ locales: [{ ...base, skipped: { ...base.skipped, reviewed: 4 } }] }))
    await expect(reviewHandler({ recheck: true })).resolves.toBe(0)
    expect(review).toHaveBeenCalledWith({ recheck: true })
    expect(loggerLog).toHaveBeenCalledWith('fr: 3 with findings, 2 reviewed, 1 corrected, 1 unchanged; skipped 1 adopted, 4 accepted earlier (--recheck sends them)')
  })

  it('prints one line for a hand-written locale', async () => {
    const base = result().locales[0]!
    engineReturning(result({ locales: [{ ...base, locale: 'en', toReview: 0, reviewed: 0, corrected: 0, unchanged: 0, skipped: { ...base.skipped, adopted: 0, handWritten: 3 } }] }))
    await expect(reviewHandler({})).resolves.toBe(0)
    expect(loggerLog).toHaveBeenCalledWith('en: hand-written locale, not reviewed (3 with findings)')
  })

  it('passes --min-severity and exits 2 for an invalid value', async () => {
    const review = engineReturning(result())
    await expect(reviewHandler({ checks: 'unchanged', minSeverity: 'warning' })).resolves.toBe(0)
    expect(review).toHaveBeenCalledWith({ checks: ['unchanged'], minSeverity: 'warning' })
    await expect(reviewHandler({ minSeverity: 'error' })).resolves.toBe(2)
    expect(loggerError).toHaveBeenCalledWith('Invalid --min-severity: expected info or warning')
  })

  it('says corrections are written only when a stopped run sent values', async () => {
    const lines = (): string[] => loggerLog.mock.calls.map(([line]) => String(line))
    const base = result().locales[0]!
    const estimateStop = { reason: 'budget' as const, message: 'Estimate $2.00 exceeds budget $1.00; nothing sent' }
    const nothingSent = { ...base, reviewed: 0, corrected: 0, unchanged: 0, notSent: 2 }

    engineReturning(result({ locales: [nothingSent], correctedIds: {}, stopped: estimateStop }))
    await expect(reviewHandler({ dry: true, maxCost: '1' })).resolves.toBe(4)
    expect(lines()).toContain('Stopped: Estimate $2.00 exceeds budget $1.00; nothing sent. Raise --max-cost to run it.')
    expect(lines().some(line => line.includes('are written'))).toBe(false)

    loggerLog.mockClear()
    engineReturning(result({ locales: [nothingSent], correctedIds: {}, stopped: estimateStop }))
    await expect(reviewHandler({ maxCost: '1' })).resolves.toBe(4)
    expect(lines()).toContain('Stopped: Estimate $2.00 exceeds budget $1.00; nothing sent. Raise --max-cost or rerun later.')
    expect(lines().some(line => line.includes('are written'))).toBe(false)

    loggerLog.mockClear()
    engineReturning(result({ locales: [{ ...base, reviewed: 1, notSent: 1 }], stopped: { reason: 'budget', message: 'budget $0.50 reached' } }))
    await expect(reviewHandler({})).resolves.toBe(4)
    expect(lines()).toContain('Stopped: budget $0.50 reached. Corrections so far are written; raise --max-cost or rerun later.')
  })

  it('exits 4 on a cost stop and 3 when review requests failed', async () => {
    engineReturning(result({ stopped: { reason: 'budget', message: 'Estimate $2.00 exceeds budget $1.00; nothing sent' } }))
    await expect(reviewHandler({})).resolves.toBe(4)
    engineReturning(result({ locales: [{ ...result().locales[0]!, failed: 1 }] }))
    await expect(reviewHandler({})).resolves.toBe(3)
  })

  it('prints values not sent after a stop, and values to review with dry', async () => {
    engineReturning(result({
      locales: [{ ...result().locales[0]!, reviewed: 1, unchanged: 0, notSent: 1 }],
      stopped: { reason: 'budget', message: 'budget $0.50 reached' },
    }))
    await expect(reviewHandler({})).resolves.toBe(4)
    expect(loggerLog).toHaveBeenCalledWith('fr: 3 with findings, 1 reviewed, 1 corrected, 0 unchanged, 1 not sent (stopped); skipped 1 adopted')
    engineReturning(result({ locales: [{ ...result().locales[0]!, reviewed: 0, corrected: 0, unchanged: 0 }], correctedIds: {} }))
    await expect(reviewHandler({ dry: true })).resolves.toBe(0)
    expect(loggerLog).toHaveBeenCalledWith('fr: 3 with findings, 2 to review; skipped 1 adopted')
  })

  it('exits 2 for an unknown check, a missing baseline or an invalid --max-cost', async () => {
    await expect(reviewHandler({ checks: 'placeholders' })).resolves.toBe(2)
    expect(loggerError).toHaveBeenCalledWith(expect.stringContaining('Invalid --checks: placeholders'))
    await expect(reviewHandler({ baseline: '/does/not/exist.txt' })).resolves.toBe(2)
    await expect(reviewHandler({ maxCost: '-1' })).resolves.toBe(2)
    expect(mockCreateEngine).not.toHaveBeenCalled()
  })

  it('exits 2 with a clear message for the DeepL adapter', async () => {
    const config: LexaflowConfig = resolveConfig({ sourceLocale: 'de', targetLocales: ['fr'], sourceFiles: ['i18n/de.json'], outputFormat: 'i18next', adapter: 'deepl', deepl: { apiKey: 'not-a-real-key' } })
    mockLoadConfig.mockResolvedValueOnce(config)
    await expect(reviewHandler({})).resolves.toBe(2)
    expect(loggerError).toHaveBeenCalledWith('review: the "deepl" adapter cannot review existing translations; set adapter: \'ai\'')
  })

  it('writes the result as JSON', async () => {
    engineReturning(result())
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    await expect(reviewHandler({ json: true })).resolves.toBe(0)
    expect(String(write.mock.calls[0]![0])).toContain('"correctedIds"')
    write.mockRestore()
  })
})
