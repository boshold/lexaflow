import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CALIBRATION_FILE, CALIBRATION_MIN_ITEMS, CalibrationStore, calibrationPath, rangeFactors, UNCALIBRATED_RANGE,
} from '../../../../src/adapters/ai/calibration.js'
import type { CalibrationSample } from '../../../../src/adapters/ai/calibration.js'

const logs = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock('../../../../src/utils/logger.js', () => ({ createLogger: () => ({ warn: logs.warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() }) }))

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'lexaflow-calibration-')) })
afterEach(async () => {
  logs.warn.mockClear()
  await rm(dir, { recursive: true, force: true })
})

const now = () => Date.parse('2026-11-20T10:00:00.000Z')
const sample = (patch: Partial<CalibrationSample> = {}): CalibrationSample => ({
  provider: 'anthropic', model: 'claude-haiku-5-5', locale: 'de', kind: 'translation', items: 100,
  plannedInputTokens: 1000, plannedOutputTokens: 1000, measuredInputTokens: 1000, measuredOutputTokens: 1500, ...patch,
})
const key = { provider: 'anthropic', model: 'claude-haiku-5-5', locale: 'de', kind: 'translation' } as const

describe('CalibrationStore', () => {
  it('lives next to the lock file', () => {
    expect(calibrationPath('/project/i18n/.lexaflow-lock.json')).toBe(join('/project/i18n', CALIBRATION_FILE))
  })

  it('applies no correction before enough items were recorded', async () => {
    const store = new CalibrationStore(join(dir, CALIBRATION_FILE), now)
    await store.record([sample({ items: CALIBRATION_MIN_ITEMS - 1 })])
    expect((await store.load()).correction(key)).toBeUndefined()
    await store.record([sample({ items: 1 })])
    expect((await store.load()).correction(key)).toMatchObject({ input: 1, output: 1.5, items: CALIBRATION_MIN_ITEMS })
  })

  it('weights runs by items, persists without texts or keys, and reloads from disk', async () => {
    const file = join(dir, CALIBRATION_FILE)
    await new CalibrationStore(file, now).record([
      sample({ items: 300, measuredOutputTokens: 1200 }),
      sample({ items: 100, measuredOutputTokens: 2000 }),
    ])
    const correction = (await new CalibrationStore(file, now).load()).correction(key)
    expect(correction?.output).toBeCloseTo((300 * 1.2 + 100 * 2) / 400, 6)
    const raw = await readFile(file, 'utf8')
    expect(JSON.parse(raw)).toMatchObject({ version: 1, entries: { 'anthropic/claude-haiku-5-5/de/translation': { items: 400, runs: 2 } } })
    expect(raw).not.toMatch(/apiKey|sk-|text/)
  })

  it('bounds each ratio', async () => {
    const store = new CalibrationStore(join(dir, CALIBRATION_FILE), now)
    await store.record([sample({ items: 1000, measuredInputTokens: 100, measuredOutputTokens: 10_000 })])
    expect((await store.load()).correction(key)).toMatchObject({ input: 0.7, output: 2.5 })
  })

  it('falls back to the model across languages for a language without enough items', async () => {
    const store = new CalibrationStore(join(dir, CALIBRATION_FILE), now)
    await store.record([sample({ locale: 'fr', items: 300 }), sample({ locale: 'pl', items: 300 })])
    expect((await store.load()).correction({ ...key, locale: 'ja' })).toMatchObject({ output: 1.5, items: 600 })
  })

  it('ignores a corrupt file with a warning and overwrites it on the next record', async () => {
    const file = join(dir, CALIBRATION_FILE)
    await writeFile(file, '{"version":1,"entries":{"x":{"items":"many"}}}')
    const store = new CalibrationStore(file, now)
    expect((await store.load()).correction(key)).toBeUndefined()
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining(CALIBRATION_FILE))
    await store.record([sample({ items: CALIBRATION_MIN_ITEMS })])
    expect((await new CalibrationStore(file, now).load()).correction(key)).toBeDefined()
  })

  it('widens the range by the spread between runs, at least by a floor', async () => {
    expect(rangeFactors(undefined)).toEqual(UNCALIBRATED_RANGE)
    expect(rangeFactors({ input: 1, output: 1, spread: 0, items: 500 })).toEqual({ low: 0.95, high: 1.1 })
    expect(rangeFactors({ input: 1, output: 1, spread: 0.2, items: 500 })).toEqual({ low: 0.8, high: 1.4 })
    expect(rangeFactors({ input: 1, output: 1, spread: 1.66, items: 500 })).toEqual({ low: 0.5, high: 2 })
  })

  it('records the spread of per-run ratios', async () => {
    const store = new CalibrationStore(join(dir, CALIBRATION_FILE), now)
    await store.record([sample({ items: 200, measuredOutputTokens: 1000 })])
    await store.record([sample({ items: 200, measuredOutputTokens: 2000 })])
    const correction = (await store.load()).correction(key)
    expect(correction?.output).toBeCloseTo(1.5, 6)
    // Cost ratios 1 and 11/6 at output weight 5: mean 17/12, deviation 5/12
    expect(correction?.spread).toBeCloseTo(5 / 17, 6)
  })

  it('records no spread for runs without measured tokens', async () => {
    const store = new CalibrationStore(join(dir, CALIBRATION_FILE), now)
    await store.record([sample({ items: 300, measuredInputTokens: 0, measuredOutputTokens: 0 })])
    expect((await store.load()).correction(key)?.spread).toBe(0)
  })

  it('ignores samples without items or planned tokens and writes nothing for them', async () => {
    const file = join(dir, CALIBRATION_FILE)
    const store = new CalibrationStore(file, now)
    await store.record([sample({ items: 0 }), sample({ items: 300, plannedInputTokens: 0 }), sample({ items: 300, plannedOutputTokens: 0 })])
    await expect(readFile(file, 'utf8')).rejects.toThrow()
    expect((await store.load()).correction(key)).toBeUndefined()
  })

  it('preserves recorded estimates across invalid measurements and restart', async () => {
    const file = join(dir, CALIBRATION_FILE)
    const store = new CalibrationStore(file, now)
    await store.record([sample({ items: 300 })])
    const before = (await store.load()).correction(key)
    await store.record([
      sample({ items: Infinity }), sample({ measuredInputTokens: NaN }),
      sample({ measuredOutputTokens: -1 }), sample({ plannedInputTokens: Infinity }),
      sample({ plannedOutputTokens: Infinity }),
    ])
    expect((await new CalibrationStore(file, now).load()).correction(key)).toEqual(before)
  })

  it('prefers a measured retry over related and cross-locale estimates', async () => {
    const store = new CalibrationStore(join(dir, CALIBRATION_FILE), now)
    await store.record([
      sample({ items: 300 }),
      sample({ kind: 'retry', locale: 'de', items: 200, measuredOutputTokens: 900 }),
      sample({ kind: 'retry', locale: 'fr', items: 200, measuredOutputTokens: 1900 }),
    ])
    const view = await store.load()
    expect(view.correction({ ...key, kind: 'retry' })?.output).toBeCloseTo(0.9)
    expect(view.correction({ ...key, kind: 'retry', locale: 'pl' })?.output).toBeCloseTo(1.4)
    expect(view.correction({ ...key, kind: 'review' })).toBeUndefined()
  })

  it('fades runs older than the item memory', async () => {
    const store = new CalibrationStore(join(dir, CALIBRATION_FILE), now)
    await store.record([sample({ items: 6000, measuredOutputTokens: 1000 })])
    await store.record([sample({ items: 5000, measuredOutputTokens: 2000 })])
    expect((await store.load()).correction(key)?.output).toBeCloseTo(1.5, 6)
  })

  it('uses the translation entry for retries and the review entry for flagged reviews', async () => {
    const store = new CalibrationStore(join(dir, CALIBRATION_FILE), now)
    await store.record([sample({ items: 300 }), sample({ kind: 'review', items: 300, measuredOutputTokens: 2000 })])
    const view = await store.load()
    expect(view.correction({ ...key, kind: 'retry' })).toMatchObject({ output: 1.5 })
    expect(view.correction({ ...key, kind: 'flagged-review' })).toMatchObject({ output: 2 })
  })
})

describe('calibration persistence', () => {
  it('weights input and output costs independently and reloads queued observations', async () => {
    const file = join(dir, CALIBRATION_FILE)
    const store = new CalibrationStore(file, now)
    await Promise.all([
      store.record([sample({ items: 300, plannedInputTokens: 200, plannedOutputTokens: 400, measuredInputTokens: 160, measuredOutputTokens: 500 })]),
      store.record([sample({ items: 100, plannedInputTokens: 100, plannedOutputTokens: 30, measuredInputTokens: 150, measuredOutputTokens: 15 })]),
    ])
    const correction = (await new CalibrationStore(file, now).load()).correction(key)
    const firstCost = (160 + 5 * 500) / (200 + 5 * 400)
    const secondCost = (150 + 5 * 15) / (100 + 5 * 30)
    const mean = (3 * firstCost + secondCost) / 4
    const variance = (3 * (firstCost - mean) ** 2 + (secondCost - mean) ** 2) / 4
    expect(correction?.spread).toBeCloseTo(Math.sqrt(variance) / mean, 10)
    expect(correction?.input).toBeCloseTo(0.975)
    expect(correction?.output).toBeCloseTo(1.0625)
    expect(correction?.items).toBe(400)
  })

  it('maintains older variance proportionally when history fades', async () => {
    const store = new CalibrationStore(join(dir, CALIBRATION_FILE), now)
    await store.record([
      sample({ items: 3000, measuredInputTokens: 1000, measuredOutputTokens: 1000 }),
      sample({ items: 3000, measuredInputTokens: 2000, measuredOutputTokens: 2000 }),
      sample({ items: 5000, measuredInputTokens: 1500, measuredOutputTokens: 1500 }),
    ])
    const correction = (await store.load()).correction(key)
    expect(correction?.spread).toBeCloseTo(Math.sqrt(0.125) / 1.5, 10)
  })

  it('recovers after a failed persistence attempt', async () => {
    const parent = join(dir, 'later-created')
    const file = join(parent, CALIBRATION_FILE)
    const store = new CalibrationStore(file, now)
    await store.record([sample()])
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining(`Could not write ${file}:`))
    await mkdir(parent)
    await store.record([sample()])
    expect((await new CalibrationStore(file).load()).correction(key)).toMatchObject({ items: 200, input: 1, output: 1.5 })
  })
})
