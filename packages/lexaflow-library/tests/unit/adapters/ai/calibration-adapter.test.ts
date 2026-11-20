import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { CALIBRATION_FILE, CalibrationStore } from '../../../../src/adapters/ai/calibration.js'
import { estimateAiRequest } from '../../../../src/adapters/ai/estimate.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import type { PriceLookup } from '../../../../src/adapters/ai/usage.js'
import type { TranslateBatchRequest } from '../../../../src/types/adapter.js'
import { translatorModel } from './mock-model.js'
import { translationConfig } from '../../../support/config.js'

vi.mock('../../../../src/utils/logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }))

const ItemsSchema = z.object({ items: z.array(z.looseObject({ id: z.string(), translation: z.string().optional() })) })

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'lexaflow-calibration-adapter-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const price: PriceLookup = tokens => (tokens.inputTokens + tokens.outputTokens * 5) / 1_000_000
const config = (overrides: Record<string, unknown> = {}) => AiConfigSchema.parse({
  provider: 'google', apiKey: 'not-a-real-key', tier: 'paid', model: 'translation-model', review: false, batchSize: 50, rateLimit: { rpm: 100_000, tpm: 100_000_000 }, ...overrides,
})
const request = (): TranslateBatchRequest => ({
  sourceLocale: 'en', targetLocale: 'de',
  texts: Array.from({ length: 250 }, (_, index) => ({ id: `app::k${index}`, key: `k${index}`, value: `Open the settings page number ${index}` })),
})
const model = () => translatorModel(items => items.map(item => ({ id: item.id, text: `Einstellungsseite Nummer ${item.text.replace(/\D+/g, '')} öffnen` })))

describe('AiAdapter calibration', () => {
  it('records planned against measured tokens and corrects the next estimate', async () => {
    const store = new CalibrationStore(join(dir, CALIBRATION_FILE))
    const adapter = new AiAdapter(config(), translationConfig({ concurrency: 2, retries: 0, failureMode: 'continue' }), { model: model(), priceLookup: price })
    adapter.useCalibration(store)
    const before = await adapter.estimate(request())
    expect(before.range).toMatchObject({ calibrated: false })

    const result = await adapter.translateBatch(request())
    expect(result.translations).toHaveLength(250)
    const saved: unknown = JSON.parse(await readFile(join(dir, CALIBRATION_FILE), 'utf8'))
    // The mock model reports 10 input and 5 output tokens per request, far below the plan: both ratios hit their bound
    expect(saved).toMatchObject({ entries: { 'google/translation-model/de/translation': { items: 250, runs: 1 } } })

    const after = await adapter.estimate(request())
    expect(after.range).toMatchObject({ calibrated: true, calibrationItems: 250 })
    // rounded up per request
    expect(Math.abs((after.inputTokens ?? 0) - (before.inputTokens ?? 0) * 0.7)).toBeLessThanOrEqual(after.requests)
    expect(after.range?.low).toBeLessThan(after.costUsd ?? 0)
    expect(after.range?.high).toBeGreaterThan(after.costUsd ?? 0)
  })

  it('tags each usage attempt with its request kind', async () => {
    const reviewing = new MockLanguageModelV4({
      provider: 'mock-provider', modelId: 'mock-model',
      doGenerate: async (options) => {
        const payload = ItemsSchema.parse(JSON.parse(options.prompt.filter(message => message.role === 'user')
          .flatMap(message => message.content).flatMap(part => part.type === 'text' ? [part.text] : []).join('')))
        const review = payload.items.some(item => item.translation !== undefined)
        const json = review ? { corrections: [], confirmedIds: payload.items.map(item => item.id) }
          : { items: payload.items.map(item => ({ id: item.id, text: `Einstellungsseite Nummer ${item.id} öffnen` })) }
        return { content: [{ type: 'text', text: JSON.stringify(json) }], finishReason: { unified: 'stop', raw: 'stop' },
          usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }, warnings: [] }
      },
    })
    const adapter = new AiAdapter(config({ review: true }), translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model: reviewing, reviewModel: reviewing, priceLookup: price })
    const result = await adapter.translateBatch({ ...request(), texts: request().texts.slice(0, 2) })
    expect(result.usage?.attempts?.map(attempt => attempt.kind)).toEqual(['translation', 'review'])
  })

  it('reads and writes nothing with ai.calibration false', async () => {
    const adapter = new AiAdapter(config({ calibration: false }), translationConfig({ concurrency: 2, retries: 0, failureMode: 'continue' }), { model: model(), priceLookup: price })
    adapter.useCalibration(new CalibrationStore(join(dir, CALIBRATION_FILE)))
    await adapter.translateBatch(request())
    await expect(access(join(dir, CALIBRATION_FILE))).rejects.toThrow()
    expect((await adapter.estimate(request())).range).toMatchObject({ calibrated: false })
  })

  it('applies a correction in the offline estimate', async () => {
    const store = new CalibrationStore(join(dir, CALIBRATION_FILE))
    await store.record([{ provider: 'google', model: 'translation-model', locale: 'de', kind: 'translation', items: 400,
      plannedInputTokens: 1000, plannedOutputTokens: 1000, measuredInputTokens: 1100, measuredOutputTokens: 2000 }])
    const options = { config: config(), model: 'translation-model', priceLookup: price }
    const plain = await estimateAiRequest(request(), options)
    const corrected = await estimateAiRequest(request(), { ...options, calibration: await store.load() })
    // translation requests double; the few retry requests have no calibration of their own
    expect(corrected.outputTokens ?? 0).toBeGreaterThan((plain.outputTokens ?? 0) * 1.9)
    expect(corrected.range).toMatchObject({ calibrated: true, calibrationItems: 400 })
    expect(corrected.range?.mid).toBe(corrected.costUsd)
  })
})
