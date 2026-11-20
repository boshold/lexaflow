import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createEngine } from '../../src/index.js'
import { estimateAiRequest } from '../../src/adapters/ai/estimate.js'
import { aiInstructionOptions } from '../../src/adapters/ai/plan.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'

const directories: string[] = []
afterEach(async () => { for (const cwd of directories.splice(0)) await rm(cwd, { recursive: true, force: true }) })

// Issue #71: the offline `--dry` estimate builds its requests with the instruction options the adapter sends
describe('offline estimate instructions', () => {
  it.each([
    ['vue-i18n', 'source'],
    ['vue-i18n', 'cldr'],
    ['i18next', 'source'],
  ] as const)('%s with %s pipe plurals estimates like the adapter, without plural texts', async (outputFormat, pipePlurals) => {
    const cwd = await mkdtemp(resolve('.offline-estimate-'))
    directories.push(cwd)
    await writeFile(join(cwd, 'source.json'), JSON.stringify({ save: 'Save', cancel: 'Cancel the order' }))
    const ai = { provider: 'anthropic', review: false, model: 'claude-haiku-5-5' } as const
    const engine = createEngine({ sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputFormat, outputDir: 'out', output: { pipePlurals }, adapter: 'ai', ai }, { cwd })
    const dry = await engine.translate({ dry: true })
    const expected = await estimateAiRequest({ sourceLocale: 'en', targetLocale: 'de', texts: [] }, {
      config: AiConfigSchema.parse(ai), model: ai.model, instructionOptions: aiInstructionOptions({ outputFormat, output: { pipePlurals } }),
    })
    const withoutRule = await estimateAiRequest({ sourceLocale: 'en', targetLocale: 'de', texts: [] }, {
      config: AiConfigSchema.parse(ai), model: ai.model, instructionOptions: {},
    })
    expect(expected.inputTokens).toBe(withoutRule.inputTokens)
    const total = dry.estimate?.total
    expect(total?.requests).toBe(1)
    const vue = outputFormat !== 'i18next'
    const plain = await estimateAiRequest({ sourceLocale: 'en', targetLocale: 'de', texts: [
      { id: 'a', key: 'save', value: 'Save' }, { id: 'b', key: 'cancel', value: 'Cancel the order' },
    ] }, { config: AiConfigSchema.parse(ai), model: ai.model, instructionOptions: {} })
    const sent = await estimateAiRequest({ sourceLocale: 'en', targetLocale: 'de', texts: [
      { id: 'a', key: 'save', value: 'Save' }, { id: 'b', key: 'cancel', value: 'Cancel the order' },
    ] }, { config: AiConfigSchema.parse(ai), model: ai.model, instructionOptions: aiInstructionOptions({ outputFormat, output: { pipePlurals } }) })
    expect(total?.inputTokens).toBe(sent.inputTokens)
    if (vue) expect(sent.inputTokens).toBeGreaterThan(plain.inputTokens ?? 0)
  })
})
