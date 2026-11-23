import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { estimateAiRequest } from '../../src/adapters/ai/estimate.js'
import { aiInstructionOptions } from '../../src/adapters/ai/plan.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { runPipeline } from '../../src/core/engine.js'
import type { AdapterEstimate, TranslateBatchRequest } from '../../src/types/adapter.js'

const directories: string[] = []
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }) })

/**
 * Live runs, anthropic claude-haiku-5-5, en → de, fr, pl, ja, ru, ro, 118 keys, vue-i18n, review on (2026-11):
 * $0.01920 without prompt caching, $0.01869 with the cross-locale cache reads
 */
const ACTUAL_USD = { uncached: 0.0192, cached: 0.01869 }

describe('uncalibrated estimate of the smoke catalog', () => {
  it('has a range that covers the measured cost', async () => {
    const cwd = await mkdtemp(resolve('.estimate-fixture-'))
    directories.push(cwd)
    await copyFile(resolve('tests/fixtures/estimate-smoke/common.json'), join(cwd, 'common.json'))
    const ai = { provider: 'anthropic', model: 'claude-haiku-5-5', review: true } as const
    const config = { sourceLocale: 'en', targetLocales: ['de', 'fr', 'pl', 'ja', 'ru', 'ro'], sourceFiles: ['common.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'ai', ai }
    const estimates: AdapterEstimate[] = []
    const estimateOffline = async (request: TranslateBatchRequest) => {
      const estimate = await estimateAiRequest(request, {
        config: AiConfigSchema.parse(ai), model: ai.model, instructionOptions: aiInstructionOptions({ outputFormat: 'vue-i18n' }),
      })
      estimates.push(estimate)
      return estimate
    }
    const result = await runPipeline({ cwd, config, sources: [{ file: join(cwd, 'common.json'), namespace: 'common' }], estimateOffline }, { dry: true })

    expect(result.estimate?.total.requests).toBe(24)
    const sum = (pick: (estimate: AdapterEstimate) => number | null | undefined) => estimates.reduce((total, estimate) => total + (pick(estimate) ?? 0), 0)
    const low = sum(estimate => estimate.range?.low)
    const high = sum(estimate => estimate.range?.high)
    expect(estimates.every(estimate => estimate.range?.calibrated === false)).toBe(true)
    expect(low).toBeLessThanOrEqual(ACTUAL_USD.cached)
    expect(high).toBeGreaterThanOrEqual(ACTUAL_USD.uncached)
    expect(sum(estimate => estimate.range?.mid)).toBeCloseTo(result.estimate?.total.costUsd ?? 0, 10)
  })
})
