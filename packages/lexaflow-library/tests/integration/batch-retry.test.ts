import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { flagTranslation } from '../../src/core/qa.js'
import type { TranslationConfig } from '../../src/types/config.js'
import { translatorModel } from '../unit/adapters/ai/mock-model.js'
import type { PromptItem } from '../unit/adapters/ai/mock-model.js'
import { testConfig, translationConfig } from '../support/config.js'

const testDirs: string[] = []

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const SOURCES = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`key${index}`, `Kran Nummer ${index} bestellen`]))

/** Stand-in translation: the source reversed, so no source word stays unchanged. */
function translate(items: PromptItem[]): PromptItem[] {
  return items.map(item => ({ id: item.id, text: [...item.text].reverse().join('') }))
}

function echoSource(items: PromptItem[]): PromptItem[] {
  return items
}

const HINT = 'unless it is a name, code, unit or loanword that is identical in es; then return it unchanged'

function itemCount(call: { prompt: unknown }): number {
  return (JSON.stringify(call.prompt).match(/\\"id\\":/g) ?? []).length
}

function sources(count: number): Record<string, string> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`key${String(index).padStart(3, '0')}`, `Kran Nummer ${index} bestellen`]))
}

function requestSizes(model: ReturnType<typeof translatorModel>): number[] {
  return model.doGenerateCalls.map(itemCount)
}

async function run(
  answer: (items: PromptItem[]) => PromptItem[],
  options: { retries?: number; sources?: Record<string, string>; count?: number; ai?: Record<string, unknown> } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-batch-'))
  testDirs.push(dir)
  const values = options.sources ?? (options.count === undefined ? SOURCES : sources(options.count))
  writeFileSync(join(dir, 'common.json'), JSON.stringify(values))
  const ai = AiConfigSchema.parse({
    provider: 'google',
    apiKey: 'not-a-real-key',
    review: false,
    batchSize: 10,
    rateLimit: { rpm: 100_000, tpm: 100_000_000 },
    ...options.ai,
  })
  const translation: TranslationConfig = translationConfig({ concurrency: 1, retries: options.retries ?? 2, failureMode: 'continue' })
  const model = translatorModel(answer)
  const config = testConfig({
    sourceLocale: 'de',
    targetLocales: ['es'],
    sourceFiles: ['common.json'],
    outputFormat: 'i18next',
    outputDir: join(dir, 'output'),
    lockFile: join(dir, '.lexaflow-lock.json'),
    interpolation: { prefix: '{{', suffix: '}}' },
    contextSeparator: ' > ',
    output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false },
    watch: { debounce: 500 },
    translation,
    validation: {
      keyCollisions: true,
      crossFileCollisions: true,
      requiredSuffixes: [],
      orphanedKeys: 'ignore',
      dollarCheck: true,
      consistentInterpolation: true,
    },
    adapter: 'ai',
    ai,
  })
  const adapter = new AiAdapter(ai, translation, { model })
  adapter.checkStatus = async () => ({ available: true })
  const result = await runGroupedPipeline({
    config,
    adapter,
    sources: [{ file: 'common.json', namespace: 'common' }],
    cwd: dir,
  })
  return { result, model, dir, adapter }
}

describe('echo rejection in the engine', () => {
  it('withholds a duplicated response ID without discarding unrelated valid batch members', async () => {
    const { result, model, dir } = await run(items => {
      const rows = translate(items)
      const first = rows[0]
      return first ? [...rows, { ...first, text: 'Ambiguous answer' }] : rows
    }, { retries: 0, count: 10 })
    expect(result).toMatchObject({ translated: 9, failed: 1, pending: 1 })
    expect(requestSizes(model)).toEqual([10])
    const output: unknown = JSON.parse(readFileSync(join(dir, 'output/es.json'), 'utf8'))
    expect(output).not.toHaveProperty('key000')
    expect(Object.keys(output ?? {})).toHaveLength(9)
  })

  it('re-requests echoed items in halves until the provider translates them', async () => {
    const { result, model, dir } = await run(items => items.length > 1 ? echoSource(items) : translate(items))

    expect(result).toMatchObject({ translated: 10, failed: 0 })
    // 10 items halved down to single items: a full binary split, 2 * 10 - 1 requests
    expect(model.doGenerateCalls).toHaveLength(19)
    expect(result.usage?.perLocale.es?.requests).toBe(19)
    expect(model.doGenerateCalls.map(itemCount).slice(0, 3)).toEqual([10, 5, 5])
    expect(result.acceptedEchoes).toBeUndefined()
    expect(JSON.parse(readFileSync(join(dir, 'output', 'es.json'), 'utf8'))).toMatchObject({
      key0: 'nelletseb 0 remmuN narK',
      key9: 'nelletseb 9 remmuN narK',
    })
  })

  it('writes an echo that a single-item request with the echo hint returns again, and counts it', async () => {
    const { result, model, dir } = await run(echoSource)

    expect(result).toMatchObject({ translated: 10, failed: 0, errors: [], acceptedEchoes: { es: 10 } })
    expect(model.doGenerateCalls).toHaveLength(19)
    const output: unknown = JSON.parse(readFileSync(join(dir, 'output', 'es.json'), 'utf8'))
    expect(output).toEqual(SOURCES)
    // qa still reports the value as unchanged
    expect(flagTranslation(SOURCES.key0!, SOURCES.key0!, { targetLocale: 'es', glossary: {}, qa: {} }))
      .toContainEqual({ check: 'unchanged', message: 'same as the source' })
  })

  it('accepts cognate labels after one single-item request each', async () => {
    const sources = { details: 'Details', status: 'Status', iban: 'IBAN', email: 'E-Mail', diesel: 'Diesel' }
    const { result, model, dir } = await run(echoSource, { sources })

    expect(result).toMatchObject({ translated: 5, failed: 0, acceptedEchoes: { es: 5 } })
    expect(result.acceptedEchoIds).toEqual({
      es: ['details', 'diesel', 'email', 'iban', 'status'].map(key => JSON.stringify(['common', [key]])),
    })
    const single = model.doGenerateCalls.filter(call => itemCount(call) === 1)
    expect(single).toHaveLength(5)
    for (const call of single) expect(JSON.stringify(call.prompt)).toContain(HINT)
    // splits 5 -> 3 + 2 -> 2 + 1, then one request per item
    expect(model.doGenerateCalls).toHaveLength(9)
    expect(JSON.parse(readFileSync(join(dir, 'output', 'es.json'), 'utf8'))).toEqual(sources)
  })

  it('accepts a near echo of a single item after one request with the echo hint', async () => {
    const sources = { columns: 'Status Filter Export Name Liste' }
    const { result, model, dir } = await run(items => items.map(item => ({ id: item.id, text: `${item.text}n` })), { sources })

    expect(result).toMatchObject({ translated: 1, failed: 0, acceptedEchoes: { es: 1 } })
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain('80% of the source words are unchanged')
    expect(JSON.parse(readFileSync(join(dir, 'output', 'es.json'), 'utf8'))).toEqual({ columns: 'Status Filter Export Name Listen' })
  })
})

describe('adaptive batch size', () => {
  const failAboveTen = (items: PromptItem[]): PromptItem[] => items.length > 10 ? echoSource(items) : translate(items)

  function sizeCounts(sizes: number[]): Record<number, number> {
    const counts: Record<number, number> = {}
    for (const size of sizes) counts[size] = (counts[size] ?? 0) + 1
    return counts
  }

  it('halves the batch size after two failing batches in a row: 40 -> 20 -> 10', async () => {
    const { result, model, adapter } = await run(failAboveTen, { count: 160, ai: { batchSize: 40 } })

    expect(result).toMatchObject({ translated: 160, failed: 0 })
    expect(result.batchSizeChanges).toEqual({
      es: [{ afterBatch: 2, from: 40, to: 20 }, { afterBatch: 4, from: 20, to: 10 }],
    })
    // 2 batches of 40 (split to 20 and 10), 2 of 20 (split to 10), then 4 batches of 10 without splits
    const sizes = requestSizes(model)
    expect(sizeCounts(sizes)).toEqual({ 40: 2, 20: 6, 10: 16 })
    expect(sizes.slice(-4)).toEqual([10, 10, 10, 10])
    // The estimate keeps using the configured size, plus one collected retry request (1 % of 160 items)
    const texts = Array.from({ length: 160 }, (_, index) => ({ id: `common::key${index}`, key: `key${index}`, value: `Kran Nummer ${index} bestellen` }))
    await expect(adapter.estimate({ sourceLocale: 'de', targetLocale: 'es', texts })).resolves.toMatchObject({ requests: 5 })
  })

  it('keeps the configured size with adaptiveBatch: false', async () => {
    const { result, model } = await run(failAboveTen, { count: 160, ai: { batchSize: 40, adaptiveBatch: false } })

    expect(result).toMatchObject({ translated: 160, failed: 0 })
    expect(result.batchSizeChanges).toBeUndefined()
    expect(sizeCounts(requestSizes(model))).toEqual({ 40: 4, 20: 8, 10: 16 })
  })

  it('does not lower the size after a single failing batch', async () => {
    let calls = 0
    const { result } = await run((items) => {
      calls++
      return calls === 1 ? echoSource(items) : translate(items)
    }, { count: 160, ai: { batchSize: 40 } })

    expect(result).toMatchObject({ translated: 160, failed: 0 })
    expect(result.batchSizeChanges).toBeUndefined()
  })
})
