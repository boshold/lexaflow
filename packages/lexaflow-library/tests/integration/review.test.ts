import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { runPipeline } from '../../src/core/engine.js'
import { runReview } from '../../src/core/review.js'
import { createEngine } from '../../src/api/engine.js'
import { hash } from '../../src/lock/hasher.js'
import { qaFindingFingerprint } from '../../src/core/qa-baseline.js'
import { checkLocale } from '../../src/core/qa.js'
import { I18nextEmitter } from '../../src/emitters/i18next.js'
import { LockManager } from '../../src/lock/manager.js'
import type { TranslationLock } from '../../src/lock/manager.js'
import type { AiConfig, LexaflowConfig } from '../../src/types/config.js'
import type { TranslationAdapter } from '../../src/types/adapter.js'
import type { QaResult } from '../../src/types/qa.js'
import { scriptedModel, translatorModel } from '../unit/adapters/ai/mock-model.js'
import type { ScriptedResponse } from '../unit/adapters/ai/mock-model.js'
import type { PriceLookup } from '../../src/adapters/ai/usage.js'

const testDirs: string[] = []

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const translation = { concurrency: 1, retries: 2, failureMode: 'continue' } as const
const emitter = new I18nextEmitter({ namespaceMode: 'separate' })

interface Project {
  dir: string
  config: LexaflowConfig
  ai: AiConfig
  output(namespace: string): string
  values(namespace: string): Record<string, string>
}

/** Source files per namespace (German), translated to English by `translations` (source text → English) */
async function project(
  sources: Record<string, Record<string, string>>,
  translations: Record<string, string>,
  overrides: Partial<LexaflowConfig> = {},
  glossary: Record<string, Record<string, string>> = { en: { Kran: 'crane' } },
): Promise<Project> {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-review-'))
  testDirs.push(dir)
  for (const [namespace, values] of Object.entries(sources)) writeFileSync(join(dir, `${namespace}.json`), JSON.stringify(values))
  const ai = AiConfigSchema.parse({
    provider: 'google',
    apiKey: 'not-a-real-key',
    review: false,
    batchSize: 10,
    glossary,
  })
  const config: LexaflowConfig = {
    sourceLocale: 'de',
    targetLocales: ['en'],
    sourceFiles: Object.keys(sources).map(namespace => `${namespace}.json`),
    outputFormat: 'i18next',
    outputDir: join(dir, 'output'),
    lockFile: join(dir, '.lexaflow-lock.json'),
    interpolation: { prefix: '{{', suffix: '}}' },
    contextSeparator: ' > ',
    output: { namespaceMode: 'separate', indent: 2, sortKeys: true, flatKeys: false },
    watch: { debounce: 500 },
    translation,
    validation: {
      keyCollisions: true,
      crossFileCollisions: false,
      requiredSuffixes: [],
      orphanedKeys: 'ignore',
      dollarCheck: true,
      consistentInterpolation: true,
    },
    adapter: 'ai',
    ai,
    ...overrides,
  }
  const model = translatorModel(items => items.map(item => ({ id: item.id, text: translations[item.text] ?? item.text })))
  const translated = await runPipeline({ config, adapter: new AiAdapter(ai, translation, { model, interpolation: config.interpolation }), emitter, cwd: dir })
  expect(translated.failed).toBe(0)
  const output = (namespace: string): string => readFileSync(join(dir, 'output', 'en', `${namespace}.json`), 'utf8')
  return {
    dir,
    config,
    ai,
    output,
    values: namespace => z.record(z.string(), z.string()).parse(JSON.parse(output(namespace))),
  }
}

function reviewer(
  p: Project,
  responses: ScriptedResponse[],
  options: { batchSize?: number; priceLookup?: PriceLookup } = {},
): { adapter: AiAdapter; reviewModel: ReturnType<typeof scriptedModel> } {
  const reviewModel = scriptedModel(responses)
  const ai = options.batchSize === undefined ? p.ai : { ...p.ai, batchSize: options.batchSize }
  const adapter = new AiAdapter(ai, translation, {
    model: scriptedModel([]),
    reviewModel,
    interpolation: p.config.interpolation,
    ...(options.priceLookup && { priceLookup: options.priceLookup }),
  })
  return { adapter, reviewModel }
}

function correction(text: string, id = '1'): ScriptedResponse {
  return { json: { corrections: [{ id, text, reason: 'Glossary term' }] } }
}

const ReviewPayloadSchema = z.object({
  items: z.array(z.object({ id: z.string(), source: z.string(), translation: z.string(), flags: z.array(z.string()).optional() })),
})

/** Items of a review request */
function sent(model: ReturnType<typeof scriptedModel>, index = 0): z.infer<typeof ReviewPayloadSchema>['items'] {
  const text = model.doGenerateCalls[index]!.prompt
    .filter(message => message.role === 'user')
    .flatMap(message => message.content)
    .flatMap(part => part.type === 'text' ? [part.text] : [])
    .join('')
  return ReviewPayloadSchema.parse(JSON.parse(text)).items
}

async function pending(p: Project): Promise<number> {
  const result = await runPipeline({ config: p.config, adapter: { name: 'none', capabilities: {}, resolve: () => { throw new Error('no adapter') } }, emitter, cwd: p.dir }, { check: true })
  return result.pending
}

function readLock(p: Project): string {
  return readFileSync(p.config.lockFile, 'utf8')
}

async function setLock(p: Project, update: (entries: TranslationLock['entries']) => void): Promise<void> {
  const manager = new LockManager(p.config.lockFile)
  const lock = await manager.read()
  update(lock.entries)
  await manager.write(lock)
}

describe('runReview', () => {
  it('sends only the value with a finding, writes the correction and keeps the other files byte-identical', async () => {
    const p = await project(
      { crane: { open: 'Kran öffnen' }, delivery: { edit: 'Lieferung bearbeiten' }, order: { cancel: 'Auftrag stornieren' } },
      { 'Kran öffnen': 'Open hoist', 'Lieferung bearbeiten': 'Edit delivery', 'Auftrag stornieren': 'Cancel order' },
    )
    const before = { delivery: p.output('delivery'), order: p.output('order') }
    const { adapter, reviewModel } = reviewer(p, [correction('Open crane')])

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir })

    expect(result.locales).toEqual([expect.objectContaining({ locale: 'en', selected: 1, reviewed: 1, corrected: 1, unchanged: 0, dropped: 0 })])
    expect(result.correctedIds).toEqual({ en: ['crane::open::::'] })
    expect(result.usage?.total.requests).toBe(1)
    expect(reviewModel.doGenerateCalls).toHaveLength(1)
    expect(sent(reviewModel)).toEqual([{ id: '1', source: 'Kran öffnen', translation: 'Open hoist', flags: ['glossary: "Kran" should be "crane"'] }])
    expect(p.values('crane')).toEqual({ open: 'Open crane' })
    expect(p.output('delivery')).toBe(before.delivery)
    expect(p.output('order')).toBe(before.order)

    expect(await pending(p)).toBe(0)
    const again = reviewer(p, [])
    const second = await runReview({ config: p.config, adapter: again.adapter, emitter, cwd: p.dir })
    expect(second.locales[0]).toMatchObject({ selected: 0, reviewed: 0 })
    expect(again.reviewModel.doGenerateCalls).toHaveLength(0)
  })

  it('a second run with recheck sends only what still has a finding', async () => {
    const p = await project(
      { crane: { open: 'Kran öffnen', close: 'Kran schließen' } },
      { 'Kran öffnen': 'Open hoist', 'Kran schließen': 'Close hoist' },
    )
    const first = reviewer(p, [correction('Open crane')])
    await runReview({ config: p.config, adapter: first.adapter, emitter, cwd: p.dir })
    expect(p.values('crane')).toEqual({ open: 'Open crane', close: 'Close hoist' })

    const second = reviewer(p, [{ json: { corrections: [] } }])
    const result = await runReview({ config: p.config, adapter: second.adapter, emitter, cwd: p.dir }, { recheck: true })
    expect(result.locales[0]).toMatchObject({ selected: 1, reviewed: 1, corrected: 0, unchanged: 1 })
    expect(sent(second.reviewModel).map(item => item.translation)).toEqual(['Close hoist'])
  })

  it('drops a correction that fails verification and keeps the old value', async () => {
    const p = await project(
      { crane: { count: '{{count}} Kran verfügbar' } },
      { '<x id="1">count</x> Kran verfügbar': '<x id="1">count</x> hoist available' },
    )
    const lockBefore = readLock(p)
    const { adapter } = reviewer(p, [correction('One crane available'), correction('One crane available')])

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir })

    expect(result.locales[0]).toMatchObject({ reviewed: 1, corrected: 0, unchanged: 1, dropped: 1 })
    expect(p.values('crane')).toEqual({ count: '{{count}} hoist available' })
    expect(readLock(p)).toBe(lockBefore)
  })

  it('skips and counts an adopted value, a drifted value and a pending value', async () => {
    const p = await project(
      { crane: { adopted: 'Kran öffnen', drifted: 'Kran schließen', changed: 'Kran prüfen' } },
      { 'Kran öffnen': 'Open hoist', 'Kran schließen': 'Close hoist', 'Kran prüfen': 'Check hoist' },
    )
    await setLock(p, (entries) => {
      entries['crane::adopted::::']!.adopted = ['en']
    })
    writeFileSync(join(p.dir, 'output', 'en', 'crane.json'), JSON.stringify({ adopted: 'Open hoist', changed: 'Check hoist', drifted: 'Close the hoist' }))
    writeFileSync(join(p.dir, 'crane.json'), JSON.stringify({ adopted: 'Kran öffnen', drifted: 'Kran schließen', changed: 'Kran heute prüfen' }))
    const pendingBefore = await pending(p)
    const { adapter, reviewModel } = reviewer(p, [])

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir })

    expect(result.locales[0]).toMatchObject({ selected: 3, reviewed: 0, skipped: { adopted: 1, drifted: 1, pending: 1, structural: 0 } })
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
    expect(pendingBefore).toBe(2)
    expect(await pending(p)).toBe(2)
  })

  it('skips findings of the baseline and sends nothing with dry', async () => {
    const p = await project(
      { crane: { open: 'Kran öffnen', close: 'Kran schließen' } },
      { 'Kran öffnen': 'Open hoist', 'Kran schließen': 'Close hoist' },
    )
    const entries = [
      { namespace: 'crane', key: 'open', value: 'Kran öffnen' },
      { namespace: 'crane', key: 'close', value: 'Kran schließen' },
    ]
    const { findings } = checkLocale(entries, new Map([['crane::open::::', 'Open hoist'], ['crane::close::::', 'Close hoist']]), {
      sourceLocale: 'de',
      targetLocale: 'en',
      sourceInterpolation: p.config.interpolation,
      output: emitter.getInterpolationConfig(),
      pipePlurals: 'source',
      glossary: p.ai.glossary,
      qa: {},
    })
    const baseline = new Set(findings.filter(finding => finding.key === 'open').map(qaFindingFingerprint))
    const outputBefore = p.output('crane')

    const dry = reviewer(p, [])
    const estimate = await runReview({ config: p.config, adapter: dry.adapter, emitter, cwd: p.dir }, { dry: true, baseline })
    expect(estimate.locales[0]).toMatchObject({ selected: 1, toReview: 1, reviewed: 0, notSent: 0, corrected: 0 })
    expect(estimate.estimate?.total.requests).toBe(1)
    expect(dry.reviewModel.doGenerateCalls).toHaveLength(0)
    expect(p.output('crane')).toBe(outputBefore)

    const run = reviewer(p, [correction('Close crane')])
    await runReview({ config: p.config, adapter: run.adapter, emitter, cwd: p.dir }, { baseline })
    expect(sent(run.reviewModel).map(item => item.translation)).toEqual(['Close hoist'])
    expect(p.values('crane')).toEqual({ open: 'Open hoist', close: 'Close crane' })
  })

  it('keeps placeholders in place when the existing value reorders them', async () => {
    const p = await project(
      { crane: { range: 'Kran von {{start}} bis {{end}}' } },
      { 'Kran von <x id="1">start</x> bis <x id="2">end</x>': 'Hoist until <x id="2">end</x>, from <x id="1">start</x>' },
    )
    expect(p.values('crane')).toEqual({ range: 'Hoist until {{end}}, from {{start}}' })
    const { adapter, reviewModel } = reviewer(p, [correction('Crane until <x id="2">end</x>, from <x id="1">start</x>')])

    await runReview({ config: p.config, adapter, emitter, cwd: p.dir })

    expect(sent(reviewModel)[0]!.translation).toBe('Hoist until <x id="2">end</x>, from <x id="1">start</x>')
    expect(p.values('crane')).toEqual({ range: 'Crane until {{end}}, from {{start}}' })
  })

  it('reviews entries with the same source and different existing translations separately', async () => {
    const p = await project(
      { crane: { first: 'Kran öffnen', second: 'Kran öffnen' } },
      { 'Kran öffnen': 'Open hoist' },
    )
    writeFileSync(join(p.dir, 'output', 'en', 'crane.json'), JSON.stringify({ first: 'Open hoist', second: 'Hoist open' }))
    await createAdopted(p)
    await setLock(p, (entries) => {
      delete entries['crane::first::::']!.adopted
      delete entries['crane::second::::']!.adopted
    })
    const { adapter, reviewModel } = reviewer(p, [{
      json: { corrections: [{ id: '1', text: 'Open crane', reason: 'Glossary' }, { id: '2', text: 'Crane open', reason: 'Glossary' }] },
    }])

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir })

    expect(result.locales[0]).toMatchObject({ reviewed: 2, corrected: 2 })
    expect(sent(reviewModel).map(item => item.translation)).toEqual(['Open hoist', 'Hoist open'])
    expect(p.values('crane')).toEqual({ first: 'Open crane', second: 'Crane open' })
  })

  it('sends only leftover findings with checks leftover', async () => {
    const p = await project(
      { crane: { open: 'Kran öffnen', edit: 'Lieferung bearbeiten' } },
      { 'Kran öffnen': 'Open hoist', 'Lieferung bearbeiten': 'Edit Lieferung' },
    )
    const { adapter, reviewModel } = reviewer(p, [correction('Edit delivery')])

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir }, { checks: ['leftover'] })

    expect(result.locales[0]).toMatchObject({ selected: 1, corrected: 1 })
    expect(sent(reviewModel)).toEqual([expect.objectContaining({ translation: 'Edit Lieferung', flags: ['leftover: source-language words: Lieferung'] })])
    expect(p.values('crane')).toEqual({ open: 'Open hoist', edit: 'Edit delivery' })
  })

  it('counts values not sent after a budget stop and keeps the corrections written before it', async () => {
    const p = await project(
      { crane: { open: 'Kran öffnen', close: 'Kran schließen' } },
      { 'Kran öffnen': 'Open hoist', 'Kran schließen': 'Close hoist' },
      { targetLocales: ['en', 'fr'] },
      { en: { Kran: 'crane' }, fr: { Kran: 'grue' } },
    )
    // Estimated requests are large and free, so the run starts; each billed mock request (15 tokens) costs 0.6
    const priceLookup: PriceLookup = ({ inputTokens, outputTokens }) => inputTokens + outputTokens <= 15 ? 0.6 : 0
    const { adapter, reviewModel } = reviewer(p, [correction('Open crane')], { batchSize: 1, priceLookup })

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir }, { maxCost: 0.5 })

    expect(result.stopped).toMatchObject({ reason: 'budget' })
    expect(reviewModel.doGenerateCalls).toHaveLength(1)
    expect(result.locales).toEqual([
      expect.objectContaining({ locale: 'en', toReview: 2, reviewed: 1, corrected: 1, unchanged: 0, notSent: 1 }),
      expect.objectContaining({ locale: 'fr', toReview: 2, reviewed: 0, corrected: 0, unchanged: 0, notSent: 2 }),
    ])
    expect(p.values('crane')).toEqual({ open: 'Open crane', close: 'Close hoist' })
    expect(await pending(p)).toBe(0)
  })

  it('counts every value as not sent when the estimate exceeds the cap', async () => {
    const p = await project({ crane: { open: 'Kran öffnen' } }, { 'Kran öffnen': 'Open hoist' })
    const { adapter, reviewModel } = reviewer(p, [], { priceLookup: () => 1 })

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir }, { maxCost: 0.5 })

    expect(result.stopped?.message).toMatch(/^Estimate \$1\.00 exceeds budget \$0\.50/)
    expect(result.locales[0]).toMatchObject({ toReview: 1, reviewed: 0, notSent: 1 })
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
  })

  it('does not send a value with a placeholder finding', async () => {
    const p = await project(
      { crane: { count: '{{count}} Kran verfügbar' } },
      { '<x id="1">count</x> Kran verfügbar': '<x id="1">count</x> hoist available' },
    )
    writeFileSync(join(p.dir, 'output', 'en', 'crane.json'), JSON.stringify({ count: 'Hoist available' }))
    await createAdopted(p)
    await setLock(p, (entries) => {
      delete entries['crane::count::::']!.adopted
    })
    const { adapter, reviewModel } = reviewer(p, [])

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir })

    expect(result.locales[0]).toMatchObject({ selected: 1, reviewed: 0, skipped: { structural: 1 } })
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
  })

  it('rejects an adapter without review and a check it cannot review', async () => {
    const p = await project({ crane: { open: 'Kran öffnen' } }, { 'Kran öffnen': 'Open hoist' })
    const deepl: TranslationAdapter = {
      name: 'deepl',
      async translateBatch() {
        return { translations: [] }
      },
      async checkStatus() {
        return { available: true }
      },
      validateConfig() {},
    }
    await expect(runReview({ config: { ...p.config, adapter: 'deepl' }, adapter: deepl, emitter, cwd: p.dir }))
      .rejects.toThrow('review: the "deepl" adapter cannot review existing translations')
    const { adapter } = reviewer(p, [])
    await expect(runReview({ config: p.config, adapter, emitter, cwd: p.dir }, { checks: ['placeholders'] }))
      .rejects.toThrow('review: cannot review placeholders findings')
  })
})

/** Accepts the current outputs as hand edits so the lock matches them */
async function createAdopted(p: Project): Promise<void> {
  const { createEngine } = await import('../../src/api/engine.js')
  const cwd = process.cwd()
  process.chdir(p.dir)
  try {
    await createEngine(p.config).adopt({ locales: ['en'] })
  } finally {
    process.chdir(cwd)
  }
}

describe('review memory', () => {
  const glossary = { en: { Datei: 'file' } }
  const memory = (value: string, checks: string[]): string => `${hash(value)}:${[...checks].sort().join(',')}`
  const id = 'doc::open::::'

  async function qaOf(p: Project): Promise<QaResult> {
    const cwd = process.cwd()
    process.chdir(p.dir)
    try {
      return await createEngine(p.config).qa()
    } finally {
      process.chdir(cwd)
    }
  }

  async function reviewedLock(p: Project, entry = id): Promise<Record<string, string> | undefined> {
    return (await new LockManager(p.config.lockFile).read()).entries[entry]?.reviewed
  }

  it('remembers a confirmed value, skips it on the next run and sends it again with recheck', async () => {
    const p = await project({ doc: { open: 'Datei öffnen' } }, { 'Datei öffnen': 'Open document' }, {}, glossary)

    const dry = reviewer(p, [])
    const lockBefore = readLock(p)
    await runReview({ config: p.config, adapter: dry.adapter, emitter, cwd: p.dir }, { dry: true })
    expect(readLock(p)).toBe(lockBefore)

    const first = reviewer(p, [{ json: { corrections: [] } }])
    const result = await runReview({ config: p.config, adapter: first.adapter, emitter, cwd: p.dir })
    expect(result.locales[0]).toMatchObject({ reviewed: 1, unchanged: 1, skipped: { reviewed: 0 } })
    expect(await reviewedLock(p)).toEqual({ en: memory('Open document', ['glossary']) })
    expect(await pending(p)).toBe(0)

    const second = reviewer(p, [])
    const skipped = await runReview({ config: p.config, adapter: second.adapter, emitter, cwd: p.dir })
    expect(skipped.locales[0]).toMatchObject({ selected: 1, toReview: 0, reviewed: 0, skipped: { reviewed: 1 } })
    expect(second.reviewModel.doGenerateCalls).toHaveLength(0)

    const recheck = reviewer(p, [{ json: { corrections: [] } }])
    const rechecked = await runReview({ config: p.config, adapter: recheck.adapter, emitter, cwd: p.dir }, { recheck: true })
    expect(rechecked.locales[0]).toMatchObject({ reviewed: 1, skipped: { reviewed: 0 } })
    expect(recheck.reviewModel.doGenerateCalls).toHaveLength(1)
  })

  it('remembers a corrected value with the findings of the corrected text', async () => {
    const p = await project({ doc: { open: 'Datei öffnen' } }, { 'Datei öffnen': 'Open document' }, {}, glossary)
    const { adapter } = reviewer(p, [correction('open file')])
    await runReview({ config: p.config, adapter, emitter, cwd: p.dir })
    expect(p.values('doc')).toEqual({ open: 'open file' })
    expect(await reviewedLock(p)).toEqual({ en: memory('open file', ['capitalization']) })

    const clean = await project({ doc: { open: 'Datei öffnen' } }, { 'Datei öffnen': 'Open document' }, {}, glossary)
    await runReview({ config: clean.config, adapter: reviewer(clean, [correction('Open file')]).adapter, emitter, cwd: clean.dir })
    expect(await reviewedLock(clean)).toBeUndefined()
  })

  it('writes no memory for a dropped correction or a failed request', async () => {
    const p = await project(
      { doc: { count: '{{count}} Datei offen' } },
      { '<x id="1">count</x> Datei offen': '<x id="1">count</x> document open' },
      {},
      glossary,
    )
    const dropped = reviewer(p, [correction('One file open'), correction('One file open')])
    const droppedResult = await runReview({ config: p.config, adapter: dropped.adapter, emitter, cwd: p.dir })
    expect(droppedResult.locales[0]).toMatchObject({ reviewed: 1, dropped: 1 })

    const failing = new Error('provider down')
    const failed = reviewer(p, [failing, failing, failing])
    const failedResult = await runReview({ config: p.config, adapter: failed.adapter, emitter, cwd: p.dir })
    expect(failedResult.locales[0]).toMatchObject({ reviewed: 1, failed: 1 })

    expect(await reviewedLock(p, 'doc::count::::')).toBeUndefined()
  })

  it('sends a value again after a hand edit or a finding of another check', async () => {
    const p = await project(
      { doc: { open: 'Datei öffnen' } },
      { 'Datei öffnen': 'Open document' },
      { qa: { severity: { capitalization: 'off' } } },
      glossary,
    )
    const first = reviewer(p, [{ json: { corrections: [] } }])
    await runReview({ config: p.config, adapter: first.adapter, emitter, cwd: p.dir })
    expect(await reviewedLock(p)).toBeDefined()

    writeFileSync(join(p.dir, 'output', 'en', 'doc.json'), JSON.stringify({ open: 'open document' }))
    await setLock(p, (entries) => {
      entries[id]!.targets.en = hash('open document')
    })
    const edited = reviewer(p, [{ json: { corrections: [] } }])
    const afterEdit = await runReview({ config: p.config, adapter: edited.adapter, emitter, cwd: p.dir })
    expect(afterEdit.locales[0]).toMatchObject({ reviewed: 1, skipped: { reviewed: 0 } })
    expect(await reviewedLock(p)).toEqual({ en: memory('open document', ['glossary']) })

    const strict = { ...p, config: { ...p.config, qa: {} } }
    const another = reviewer(strict, [{ json: { corrections: [] } }])
    const afterCheck = await runReview({ config: strict.config, adapter: another.adapter, emitter, cwd: p.dir })
    expect(afterCheck.locales[0]).toMatchObject({ reviewed: 1, skipped: { reviewed: 0 } })
    expect(sent(another.reviewModel)[0]?.flags?.map(flag => flag.split(':')[0])).toEqual(['capitalization'])
    expect(await reviewedLock(p)).toEqual({ en: memory('open document', ['capitalization', 'glossary']) })
  })

  it('qa hides warnings accepted by review, counts them and never hides an error', async () => {
    const p = await project(
      { doc: { open: 'Datei öffnen', count: '{{count}} Datei offen' } },
      { 'Datei öffnen': 'Open document', '<x id="1">count</x> Datei offen': '<x id="1">count</x> document open' },
      {},
      glossary,
    )
    writeFileSync(join(p.dir, 'output', 'en', 'doc.json'), JSON.stringify({ open: 'Open document', count: 'document open' }))
    await setLock(p, (entries) => {
      entries['doc::count::::']!.targets.en = hash('document open')
    })
    const before = await qaOf(p)
    const checks = (key: string): string[] => before.findings.filter(finding => finding.key === key).map(finding => finding.check)
    expect(checks('count')).toEqual(expect.arrayContaining(['placeholders', 'glossary']))
    await setLock(p, (entries) => {
      entries['doc::open::::']!.reviewed = { en: memory('Open document', ['glossary']) }
      entries['doc::count::::']!.reviewed = { en: memory('document open', ['glossary']) }
    })

    const after = await qaOf(p)
    expect(after.findings.filter(finding => finding.reviewed).map(finding => `${finding.key}:${finding.check}`).sort())
      .toEqual(['count:glossary', 'open:glossary'])
    expect(after.findings.find(finding => finding.check === 'placeholders')?.reviewed).toBeUndefined()
    expect(after.reviewed).toBe(2)
    expect(after.errors).toBe(before.errors)
    expect(after.warnings).toBe(before.warnings - 2)
  })

  it('joins the checks of scoped reviews of the same value, so qa hides both findings', async () => {
    const p = await project({ doc: { open: 'Datei Manager' } }, { 'Datei Manager': 'File manager' }, {}, glossary)
    writeFileSync(join(p.dir, 'output', 'en', 'doc.json'), JSON.stringify({ open: 'Datei Manager' }))
    await setLock(p, (entries) => {
      entries[id]!.targets.en = hash('Datei Manager')
    })
    const checksOf = async (): Promise<string[]> => (await qaOf(p)).findings.filter(finding => !finding.reviewed).map(finding => finding.check).sort()
    expect(await checksOf()).toEqual(['glossary', 'unchanged'])

    const unchanged = reviewer(p, [{ json: { corrections: [] } }])
    await runReview({ config: p.config, adapter: unchanged.adapter, emitter, cwd: p.dir }, { checks: ['unchanged'] })
    expect(sent(unchanged.reviewModel)[0]?.flags?.map(flag => flag.split(':')[0])).toEqual(['unchanged'])
    expect(await checksOf()).toEqual(['glossary'])

    const glossaryRun = reviewer(p, [{ json: { corrections: [] } }])
    await runReview({ config: p.config, adapter: glossaryRun.adapter, emitter, cwd: p.dir }, { checks: ['glossary'] })
    expect(sent(glossaryRun.reviewModel)[0]?.flags?.map(flag => flag.split(':')[0])).toEqual(['glossary'])
    expect(await reviewedLock(p)).toEqual({ en: memory('Datei Manager', ['glossary', 'unchanged']) })
    const result = await qaOf(p)
    expect(result.findings.every(finding => finding.reviewed)).toBe(true)
    expect(result.reviewed).toBe(2)

    const all = reviewer(p, [])
    const skipped = await runReview({ config: p.config, adapter: all.adapter, emitter, cwd: p.dir })
    expect(skipped.locales[0]).toMatchObject({ toReview: 0, skipped: { reviewed: 1 } })
  })

  it('a review with a baseline accepts only the checks it sent', async () => {
    const p = await project(
      { doc: { open: 'Datei öffnen' } },
      { 'Datei öffnen': 'Open document' },
      {},
      glossary,
    )
    writeFileSync(join(p.dir, 'output', 'en', 'doc.json'), JSON.stringify({ open: 'open document' }))
    await setLock(p, (entries) => {
      entries[id]!.targets.en = hash('open document')
    })
    const before = await qaOf(p)
    const baseline = new Set(before.findings.filter(finding => finding.check === 'capitalization').map(qaFindingFingerprint))
    const run = reviewer(p, [{ json: { corrections: [] } }])
    await runReview({ config: p.config, adapter: run.adapter, emitter, cwd: p.dir }, { baseline })
    expect(sent(run.reviewModel)[0]?.flags?.map(flag => flag.split(':')[0])).toEqual(['glossary'])

    const after = await qaOf(p)
    expect(after.findings.map(finding => `${finding.check}:${finding.reviewed === true}`).sort()).toEqual(['capitalization:false', 'glossary:true'])
    expect(after.warnings).toBe(1)
  })
})

describe('review inconsistent', () => {
  it('a default run does not send an info inconsistent finding, a run with checks inconsistent or a raised severity does', async () => {
    const keys = ['a', 'b', 'c', 'd', 'e']
    const p = await project(
      { doc: Object.fromEntries(keys.map(key => [key, 'Änderungen speichern'])) },
      { 'Änderungen speichern': 'Save changes' },
      {},
      {},
    )
    writeFileSync(join(p.dir, 'output', 'en', 'doc.json'), JSON.stringify({ a: 'Save changes', b: 'Save changes', c: 'Save changes', d: 'Save changes', e: 'Store edits' }))
    await setLock(p, (entries) => {
      entries['doc::e::::']!.targets.en = hash('Store edits')
    })
    const byDefault = reviewer(p, [])
    expect((await runReview({ config: p.config, adapter: byDefault.adapter, emitter, cwd: p.dir })).locales[0]).toMatchObject({ selected: 0 })
    expect(byDefault.reviewModel.doGenerateCalls).toHaveLength(0)

    const named = reviewer(p, [{ json: { corrections: [] } }])
    expect((await runReview({ config: p.config, adapter: named.adapter, emitter, cwd: p.dir }, { checks: ['inconsistent'], recheck: true })).locales[0]).toMatchObject({ selected: 1, reviewed: 1 })

    const raised = { ...p.config, qa: { severity: { inconsistent: 'warning' as const } } }
    const warning = reviewer(p, [{ json: { corrections: [] } }])
    expect((await runReview({ config: raised, adapter: warning.adapter, emitter, cwd: p.dir }, { recheck: true })).locales[0]).toMatchObject({ selected: 1, reviewed: 1 })
  })

  it('sends the minority value with the flag text naming the majority translation', async () => {
    const keys = ['a', 'b', 'c', 'd', 'e']
    const p = await project(
      { doc: Object.fromEntries(keys.map(key => [key, 'Änderungen speichern'])) },
      { 'Änderungen speichern': 'Save changes' },
      {},
      {},
    )
    writeFileSync(join(p.dir, 'output', 'en', 'doc.json'), JSON.stringify({ a: 'Save changes', b: 'Save changes', c: 'Save changes', d: 'Save changes', e: 'Store edits' }))
    await setLock(p, (entries) => {
      entries['doc::e::::']!.targets.en = hash('Store edits')
    })
    const { adapter, reviewModel } = reviewer(p, [correction('Save changes')])

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir }, { checks: ['inconsistent'] })

    expect(sent(reviewModel)).toEqual([{
      id: '1',
      source: 'Änderungen speichern',
      translation: 'Store edits',
      flags: ['inconsistent: same source is translated as "Save changes" in 4 other values'],
    }])
    expect(result.locales[0]).toMatchObject({ selected: 1, corrected: 1 })
    expect(p.values('doc').e).toBe('Save changes')
  })
})

describe('review of grouped values', () => {
  it('sends one item with the flags of every value of the group and remembers each value with its own checks', async () => {
    const p = await project(
      { doc: { first: 'Datei öffnen', second: 'Datei öffnen' } },
      { 'Datei öffnen': 'Open document' },
      {},
      { en: { Datei: 'file' } },
    )
    writeFileSync(join(p.dir, 'output', 'en', 'doc.json'), JSON.stringify({ first: 'open document', second: 'open document' }))
    await setLock(p, (entries) => {
      entries['doc::first::::']!.targets.en = hash('open document')
      entries['doc::second::::']!.targets.en = hash('open document')
    })
    const outputs = new Map([['doc::first::::', 'open document'], ['doc::second::::', 'open document']])
    const { findings } = checkLocale([
      { namespace: 'doc', key: 'first', value: 'Datei öffnen' },
      { namespace: 'doc', key: 'second', value: 'Datei öffnen' },
    ], outputs, {
      sourceLocale: 'de',
      targetLocale: 'en',
      sourceInterpolation: p.config.interpolation,
      output: emitter.getInterpolationConfig(),
      pipePlurals: 'source',
      glossary: p.ai.glossary,
      qa: {},
    })
    const baseline = new Set(findings.filter(finding => finding.key === 'first' && finding.check === 'capitalization').map(qaFindingFingerprint))
    const { adapter, reviewModel } = reviewer(p, [{ json: { corrections: [] } }])

    await runReview({ config: p.config, adapter, emitter, cwd: p.dir }, { baseline })

    expect(reviewModel.doGenerateCalls).toHaveLength(1)
    expect(sent(reviewModel).map(item => item.flags?.map(flag => flag.split(':')[0]))).toEqual([['glossary', 'capitalization']])
    const lock = await new LockManager(p.config.lockFile).read()
    const memory = (checks: string[]): string => `${hash('open document')}:${checks.join(',')}`
    expect(lock.entries['doc::first::::']?.reviewed).toEqual({ en: memory(['glossary']) })
    expect(lock.entries['doc::second::::']?.reviewed).toEqual({ en: memory(['capitalization', 'glossary']) })
  })
})
