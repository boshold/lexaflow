import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { withUsage } from '../../src/core/usage.js'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { estimateAiReview } from '../../src/adapters/ai/estimate.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'
import { composeGroupEngine } from '../../src/api/group-engine.js'
import { createGroupedReviewService, reviewGroupedMessages, type GroupedReviewContext } from '../../src/core/grouped-review.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { createGroupedQaService } from '../../src/core/grouped-qa.js'
import { createGroupedAdoptionService } from '../../src/core/grouped-adopt.js'
import { createGroupedInspectionServices } from '../../src/core/grouped-status.js'
import { parseQaBaseline, serializeQaBaseline } from '../../src/core/qa-baseline.js'
import { parseGroupLock, serializeGroupLock } from '../../src/lock/v8-codec.js'
import { transactionJournalPath } from '../../src/lock/transaction.js'
import type { ReviewRequest, ReviewResult, TranslateBatchRequest, TranslationAdapter } from '../../src/types/adapter.js'
import type { GroupEngineServices } from '../../src/types/group-engine.js'
import { translationConfig } from '../support/config.js'

const directories: string[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }) })
/** The review context without its review estimator, for a translate run */
function pipelineContext({ estimateOffline: _review, ...context }: GroupedReviewContext): Omit<GroupedReviewContext, 'estimateOffline'> {
  return context
}
async function fixture(source: unknown = { hello: 'Open settings' }, overrides: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(resolve('.grouped-review-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify(source))
  const config = { sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'fake', ...overrides }
  const calls: ReviewRequest[] = []
  const adapter: TranslationAdapter = { name: 'fake', checkStatus: vi.fn(async () => ({ available: true })), validateConfig() {},
    translateBatch: async (request: TranslateBatchRequest) => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }),
    review: vi.fn<NonNullable<TranslationAdapter['review']>>(async request => { calls.push(request); return { corrections: [], confirmedIds: request.texts.map(text => text.id), failed: 0, dropped: 0, notSent: 0 } }) }
  const createAdapter = vi.fn(() => adapter)
  const context: GroupedReviewContext = { config, sources: [{ file: 'source.json', namespace: '' }], cwd, createAdapter }
  await runGroupedPipeline({ ...pipelineContext(context), adapter })
  const respond = (run: (request: ReviewRequest) => ReviewResult | Promise<ReviewResult>) => { adapter.review = vi.fn<NonNullable<TranslationAdapter['review']>>(async request => { calls.push(request); return run(request) }) }
  const lock = async () => parseGroupLock(await readFile(join(cwd, '.lexaflow-lock.json'), 'utf8'), join(cwd, '.lexaflow-lock.json'))
  const output = async (locale = 'de') => z.unknown().parse(JSON.parse(await readFile(join(cwd, `out/${locale}.json`), 'utf8')))
  const bytes = (file = 'out/de.json') => readFile(join(cwd, file), 'utf8')
  const qa = () => createGroupedQaService(context)()
  return { cwd, config, context, adapter, calls, createAdapter, respond, lock, output, bytes, qa }
}
async function machineOutput(f: Awaited<ReturnType<typeof fixture>>, output: unknown, locale = 'de') {
  await writeFile(join(f.cwd, `out/${locale}.json`), JSON.stringify(output))
  await createGroupedAdoptionService(f.context)({ locales: [locale] })
  const lock = await f.lock()
  for (const state of Object.values(lock.groups)) {
    const target = state.targets[locale]
    if (target) target.origin = 'machine'
  }
  await writeFile(join(f.cwd, '.lexaflow-lock.json'), serializeGroupLock(lock))
}
const options = { checks: ['unchanged'] as const }
const confirmed = (request: ReviewRequest): ReviewResult => ({ corrections: [], confirmedIds: request.texts.map(text => text.id), failed: 0, dropped: 0, notSent: 0 })
const unchangedOptions = () => ({ checks: [...options.checks] })
const estimate = { requests: 1, inputTokens: 20, outputTokens: 10, costUsd: 0.01, paidEquivalentUsd: 0.01, model: 'offline', billing: 'paid' as const }

describe('grouped standalone flagged review', () => {
  it.each(['paid', 'subscription'] as const)('retains thrown review usage and handles unknown prior %s spend', async billing => {
    const f = await fixture(undefined, { targetLocales: ['de', 'fr'] })
    f.context.estimateOffline = async () => estimate
    f.respond(() => { throw withUsage(new Error('Failed review'), { ...estimate, inputTokens: null, paidEquivalentUsd: null, costUsd: billing === 'subscription' ? 0 : null, billing }) })
    const result = await reviewGroupedMessages(f.context, { ...unchangedOptions(), maxCost: 1 })
    expect(f.calls).toHaveLength(billing === 'paid' ? 1 : 2)
    expect(result.usage?.total).toMatchObject({ requests: billing === 'paid' ? 1 : 2, inputTokens: null, paidEquivalentUsd: null })
    expect(result.stopped?.reason).toBe(billing === 'paid' ? 'budget' : undefined)
  })

  it('persists an unresolved meaning decision until explicitly approved', async () => {
    const f = await fixture()
    const before = await f.bytes()
    f.respond(request => ({ corrections: [], confirmedIds: [], unresolvedMeaning: request.texts.map(text => ({ id: text.id, reason: 'permission' })), dropped: 1, failed: 0, notSent: 0 }))
    const result = await reviewGroupedMessages(f.context, unchangedOptions())
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'MEANING_UNRESOLVED', key: 'hello' }))
    expect(result.locales[0]).toMatchObject({ unchanged: 0, corrected: 0 })
    expect(await f.bytes()).toBe(before)
    const check = () => runGroupedPipeline(pipelineContext(f.context), { check: true })
    expect(await check()).toMatchObject({ pending: 1, pendingGroups: [expect.objectContaining({ reason: 'meaning' })] })
    f.respond(confirmed)
    await reviewGroupedMessages(f.context, unchangedOptions())
    expect(await check()).toMatchObject({ pending: 0 })
  })

  it('keeps recorded conflicts through weaker AI runs until a human adopts the output', async () => {
    const f = await fixture(undefined, { adapter: 'ai', ai: { review: true, reviewMeaning: true } })
    f.respond(request => ({ corrections: [], confirmedIds: [], unresolvedMeaning: request.texts.map(text => ({ id: text.id, reason: 'deadline' })), dropped: 1, failed: 0, notSent: 0 }))
    await reviewGroupedMessages(f.context, unchangedOptions())
    const lock = await f.bytes('.lexaflow-lock.json')
    const output = await f.bytes()
    for (const ai of [{ review: true }, { review: false, reviewMeaning: true }, { review: 'flagged', reviewMeaning: true }]) {
      const context = { ...pipelineContext(f.context), config: { ...f.config, ai } }
      expect(await runGroupedPipeline(context, { force: true })).toMatchObject({ translated: 0, pending: 1, toTranslate: 0 })
      expect(await f.bytes('.lexaflow-lock.json')).toBe(lock)
      expect(await f.bytes()).toBe(output)
    }
    const ordinary = { ...f.context, config: { ...f.config, ai: { review: true } } }
    expect(await runGroupedPipeline(pipelineContext(ordinary), { check: true, mode: 'missing' })).toMatchObject({ pending: 1, toTranslate: 0 })
    expect((await reviewGroupedMessages(ordinary, unchangedOptions())).locales[0]?.skipped.pending).toBe(1)
    expect(f.calls).toHaveLength(1)
    await createGroupedAdoptionService(ordinary)({ locales: ['de'] })
    expect(await runGroupedPipeline(pipelineContext(ordinary), { check: true })).toMatchObject({ pending: 0 })
    expect(await f.bytes()).toBe(output)
  })

  it('injects the facade and records unchanged acceptance without rewriting output', async () => {
    const f = await fixture()
    const unavailable = async (): Promise<never> => { throw new Error('Unimplemented') }
    const services: GroupEngineServices = { translate: unavailable, validate: unavailable, status: unavailable, qa: createGroupedQaService(f.context), review: createGroupedReviewService(f.context), adopt: unavailable, suggestGlossary: unavailable, mergeLocks: unavailable, watch: unavailable, async stopWatch() {} }
    const engine = composeGroupEngine(services)
    const before = await f.bytes()
    const result = await engine.review(unchangedOptions())
    expect(result.locales[0]).toMatchObject({ selected: 1, toReview: 1, reviewed: 1, unchanged: 1, corrected: 0 })
    expect(await f.bytes()).toBe(before)
    expect((await engine.qa()).findings.some(finding => finding.check === 'unchanged' && finding.reviewed)).toBe(true)
    const state = await f.bytes('.lexaflow-lock.json')
    expect((await engine.review(unchangedOptions())).locales[0]?.skipped.reviewed).toBe(1)
    expect(await f.bytes('.lexaflow-lock.json')).toBe(state)
    expect(f.calls).toHaveLength(1)
  })

  it('corrects only identified groups, preserves unrelated output/state and reports group IDs', async () => {
    const f = await fixture({ hello: 'Open settings', other: 'Close settings' })
    const before = await f.lock()
    const output = z.record(z.string(), z.unknown()).parse(JSON.parse(await f.bytes()))
    await writeFile(join(f.cwd, 'out/de.json'), JSON.stringify({ ...output, orphan: 'Keep' }))
    f.respond(request => ({ ...confirmed(request), confirmedIds: [], corrections: request.texts.map(text => ({ id: text.id, translatedValue: 'Einstellungen öffnen' })) }))
    const result = await reviewGroupedMessages(f.context, { ...unchangedOptions(), keys: 'hello' })
    expect(result.correctedIds.de).toEqual(['["",["hello"]]'])
    expect(result.locales[0]).toMatchObject({ corrected: 1, unchanged: 0 })
    expect(await f.output()).toEqual({ hello: 'Einstellungen öffnen', other: 'Close settings', orphan: 'Keep' })
    expect((await f.lock()).groups['["",["other"]]']).toEqual(before.groups['["",["other"]]'])
  })

  it.each(['customInstructions', 'glossary', 'formality', 'termNotes', 'forms'] as const)('%s changes invalidate acceptance without creating translation work', async field => {
    const f = await fixture({ hello: 'Open settings', clean: 'Good morning' })
    await reviewGroupedMessages(f.context, unchangedOptions())
    const old = await f.lock()
    const ai = field === 'customInstructions' ? { customInstructions: ['Use short UI copy'] }
      : field === 'glossary' ? { glossary: { de: { settings: 'Einstellungen' } } }
      : field === 'formality' ? { formality: 'less' }
      : { termNotes: { settings: { note: 'The preferences screen', ...(field === 'forms' ? { forms: ['setting'] } : {}) } } }
    const context = { ...f.context, config: { ...f.config, ai: { provider: 'openai', ...ai } } }
    const status = await createGroupedInspectionServices(context).status()
    expect(status.locales[0]).toMatchObject({ outdated: 0, countPending: 0 })
    expect((await createGroupedQaService(context)()).findings.filter(finding => finding.check === 'unchanged').every(finding => !finding.reviewed)).toBe(true)
    expect((await reviewGroupedMessages(context, { ...unchangedOptions(), keys: 'hello' })).locales[0]?.toReview).toBe(1)
    expect((await f.lock()).groups['["",["clean"]]']).toEqual(old.groups['["",["clean"]]'])
  })

  it('recheck selects current flags only, never unflagged styles', async () => {
    const f = await fixture()
    f.respond(request => ({ ...confirmed(request), confirmedIds: [], corrections: request.texts.map(text => ({ id: text.id, translatedValue: 'Einstellungen öffnen' })) }))
    await reviewGroupedMessages(f.context, unchangedOptions())
    f.createAdapter.mockClear()
    expect((await reviewGroupedMessages({ ...f.context, config: { ...f.config, ai: { provider: 'openai', customInstructions: ['New style'] } } }, { recheck: true, checks: ['unchanged'] })).locales[0]?.toReview).toBe(0)
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it.each(['human', 'baseline'] as const)('protects %s before pending, drift or structural skip', async origin => {
    const f = await fixture()
    const lock = await f.lock()
    const target = lock.groups['["",["hello"]]']?.targets.de
    if (!target) throw new Error('Missing state')
    target.origin = origin
    target.inputHash = '0'.repeat(64)
    await writeFile(join(f.cwd, '.lexaflow-lock.json'), serializeGroupLock(lock))
    const report = (await reviewGroupedMessages(f.context, unchangedOptions())).locales[0]
    expect(report).toMatchObject({ toReview: 0, skipped: { adopted: 1, pending: 0, drifted: 0, structural: 0 } })
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('reviews values adopted with origin machine but skips baseline adoptions', async () => {
    const f = await fixture()
    const adopt = createGroupedAdoptionService(f.context)
    await adopt({ locales: ['de'], resetLock: true })
    expect((await reviewGroupedMessages(f.context, unchangedOptions())).locales[0]).toMatchObject({ toReview: 0, skipped: { adopted: 1 } })
    await adopt({ locales: ['de'], origin: 'machine' })
    expect((await f.lock()).groups['["",["hello"]]']?.targets.de?.origin).toBe('machine')
    expect((await reviewGroupedMessages(f.context, unchangedOptions())).locales[0]).toMatchObject({ toReview: 1, skipped: { adopted: 0 } })
  })

  it('skips stale sources, count work and drift in disjoint order', async () => {
    const f = await fixture({ pending: 'Open settings', count: '{{count}} settings', drift: 'Close settings' }, { output: { pipePlurals: 'cldr' } })
    const state = await f.lock()
    const pending = state.groups['["",["pending"]]']?.targets.de
    const count = state.groups['["",["count"]]']?.targets.de
    if (!pending || !count) throw new Error('Missing state')
    pending.inputHash = '0'.repeat(64)
    delete count.count
    await writeFile(join(f.cwd, '.lexaflow-lock.json'), serializeGroupLock(state))
    await writeFile(join(f.cwd, 'out/de.json'), JSON.stringify({ pending: 'Open settings', count: '{count} settings', drift: 'Close Settings' }))
    expect((await reviewGroupedMessages(f.context, { checks: ['unchanged', 'capitalization'] })).locales[0]).toMatchObject({ skipped: { pending: 2, drifted: 1 }, toReview: 0 })
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('never reviews hand-written locales; removal restores ordinary protection', async () => {
    const f = await fixture(undefined, { handWrittenLocales: ['de'] })
    const before = await f.bytes('.lexaflow-lock.json')
    const estimator = vi.fn(async () => estimate)
    for (const dry of [true, false]) expect((await reviewGroupedMessages({ ...f.context, estimateOffline: estimator }, { ...unchangedOptions(), locales: ['de'], recheck: true, dry })).locales[0]).toMatchObject({ skipped: { handWritten: 1 }, toReview: 0 })
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(estimator).not.toHaveBeenCalled()
    expect(await f.bytes('.lexaflow-lock.json')).toBe(before)
    expect((await reviewGroupedMessages({ ...f.context, config: { ...f.config, handWrittenLocales: [] } }, unchangedOptions())).locales[0]?.unchanged).toBe(1)
  })

  it.each(['dropped', 'failed', 'notSent', 'missing'] as const)('%s results never create acceptance memory', async kind => {
    const f = await fixture()
    const before = await f.bytes('.lexaflow-lock.json')
    f.respond(() => ({ corrections: [], confirmedIds: [], failed: kind === 'failed' ? 1 : 0, dropped: kind === 'dropped' ? 1 : 0, notSent: kind === 'notSent' ? 1 : 0 }))
    const result = await reviewGroupedMessages(f.context, unchangedOptions())
    expect(result.locales[0]).toMatchObject({ corrected: 0, unchanged: 0, ...(kind === 'missing' ? {} : { [kind]: 1 }) })
    expect(await f.bytes('.lexaflow-lock.json')).toBe(before)
    expect((await f.qa()).findings.every(finding => !finding.reviewed)).toBe(true)
  })

  it.each(['unknown', 'duplicate', 'overlap'] as const)('refuses %s response IDs', async kind => {
    const f = await fixture()
    f.respond(request => { const id = request.texts[0]?.id ?? ''; return { ...confirmed(request), confirmedIds: kind === 'unknown' ? [id, 'unknown'] : kind === 'duplicate' ? [id, id] : [id], corrections: kind === 'overlap' ? [{ id, translatedValue: 'Hallo' }] : [] } })
    const before = await f.bytes('.lexaflow-lock.json')
    expect((await reviewGroupedMessages(f.context, unchangedOptions())).locales[0]).toMatchObject({ corrected: 0, unchanged: 0 })
    expect(await f.bytes('.lexaflow-lock.json')).toBe(before)
  })

  it('maps reordered placeholders to source IDs and restores source spacing/literal escapes', async () => {
    const f = await fixture({ hello: 'Contact {{ first }} and {{second}} at mail@example.com' })
    const state = await f.lock()
    await writeFile(join(f.cwd, 'out/de.json'), JSON.stringify({ hello: "contact {second} and { first } at mail{'@'}example.com" }))
    await createGroupedAdoptionService(f.context)({ locales: ['de'] })
    const adopted = await f.lock()
    const target = adopted.groups['["",["hello"]]']?.targets.de
    if (!target) throw new Error('Missing state')
    target.origin = 'machine'
    await writeFile(join(f.cwd, '.lexaflow-lock.json'), serializeGroupLock(adopted))
    f.respond(request => {
      expect(request.texts[0]?.translation).toContain('<x id="2">second</x> and <x id="1">first</x>')
      expect(request.texts[0]?.translation).toContain('mail@example.com')
      return { ...confirmed(request), confirmedIds: [], corrections: request.texts.map(text => ({ id: text.id, translatedValue: 'Kontakt <x id="2">second</x> und <x id="1">first</x> unter mail@example.com' })) }
    })
    expect((await reviewGroupedMessages(f.context, { checks: ['capitalization'], recheck: true })).locales[0]?.corrected).toBe(1)
    expect(await f.output()).toEqual({ hello: "Kontakt {second} und { first } unter mail{'@'}example.com" })
    expect((await f.lock()).groups['["",["hello"]]']?.targets.de?.inputHash).toBe(state.groups['["",["hello"]]']?.targets.de?.inputHash)
  })

  it.each(['placeholder', 'syntax', 'html', 'script', 'encoding'] as const)('rejects unsafe %s corrections without changing bytes/hash', async kind => {
    const f = await fixture({ hello: 'Open {{name}} settings' }, { outputFormat: 'nuxt-i18n' })
    const before = await f.bytes()
    const lock = await f.bytes('.lexaflow-lock.json')
    const value = kind === 'placeholder' ? 'Einstellungen' : kind === 'syntax' ? 'Hallo } <x id="1">name</x>' : kind === 'html' ? '&lt;b&gt;Hallo&lt;/b&gt; <x id="1">name</x>' : kind === 'script' ? 'Привет <x id="1">name</x>' : 'EinstellÃ¼ngen <x id="1">name</x>'
    f.respond(request => ({ ...confirmed(request), confirmedIds: [], corrections: request.texts.map(text => ({ id: text.id, translatedValue: value })) }))
    const result = await reviewGroupedMessages(f.context, unchangedOptions())
    expect(result.locales[0]).toMatchObject({ corrected: 0, dropped: 1 })
    expect(await f.bytes()).toBe(before)
    expect(await f.bytes('.lexaflow-lock.json')).toBe(lock)
  })

  it('keeps whole plural groups on request failure and corrects canonical group items', async () => {
    const f = await fixture({ count: { $one: '{{count}} setting', $other: '{{count}} settings' }, other: 'Open settings' })
    const before = await f.output()
    f.respond(request => ({ ...confirmed(request), confirmedIds: request.texts.filter(text => text.key !== 'count').map(text => text.id), failed: 1 }))
    expect((await reviewGroupedMessages(f.context, unchangedOptions())).locales[0]).toMatchObject({ unchanged: 1, corrected: 0 })
    expect(await f.output()).toEqual(before)
    f.respond(request => ({ ...confirmed(request), confirmedIds: [], corrections: [...request.texts].reverse().map(text => ({ id: text.id, translatedValue: text.value.replaceAll('settings', 'Einstellungen').replaceAll('setting', 'Einstellung') })) }))
    const result = await reviewGroupedMessages(f.context, { ...unchangedOptions(), keys: 'count' })
    expect(result.locales[0]?.corrected).toBe(1)
    expect(result.correctedIds.de).toEqual(['["",["count"]]'])
  })

  it('dry is offline with optional matching estimates and leaves no resources', async () => {
    const f = await fixture()
    const before = await readdir(f.cwd)
    const lock = await f.bytes('.lexaflow-lock.json')
    f.adapter.estimateReview = vi.fn(async () => estimate)
    expect((await reviewGroupedMessages(f.context, { ...unchangedOptions(), dry: true })).estimate).toBeUndefined()
    expect(f.adapter.estimateReview).not.toHaveBeenCalled()
    const estimator = vi.fn(async (request: ReviewRequest) => { expect(request.texts[0]?.translation).toBe('Open settings'); return estimate })
    expect((await reviewGroupedMessages({ ...f.context, estimateOffline: estimator }, { ...unchangedOptions(), dry: true })).estimate?.total).toEqual(estimate)
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await readdir(f.cwd)).toEqual(before)
    expect(await f.bytes('.lexaflow-lock.json')).toBe(lock)
  })

  it('baseline filters flags, never grants structural acceptance', async () => {
    const f = await fixture()
    const baseline = parseQaBaseline(serializeQaBaseline((await f.qa()).findings))
    expect((await reviewGroupedMessages(f.context, { ...unchangedOptions(), baseline })).locales[0]?.selected).toBe(0)
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('preserves usage and stops later locales after provider budget stop', async () => {
    const f = await fixture(undefined, { targetLocales: ['de', 'fr'] })
    f.respond(request => ({ ...confirmed(request), usage: estimate, aborted: { reason: 'budget', message: 'Stopped' } }))
    const result = await reviewGroupedMessages(f.context, unchangedOptions())
    expect(result.usage?.total).toEqual(estimate)
    expect(result.stopped?.reason).toBe('budget')
    expect(result.locales[1]).toMatchObject({ reviewed: 0, notSent: 1 })
    expect(f.calls).toHaveLength(1)
  })

  it('stops before calls when estimated budget is exceeded', async () => {
    const f = await fixture()
    f.adapter.estimateReview = vi.fn(async () => estimate)
    expect((await reviewGroupedMessages(f.context, { ...unchangedOptions(), maxCost: 0 })).stopped?.reason).toBe('budget')
    expect(f.calls).toHaveLength(0)
  })

  it.each(['source', 'output', 'lock', 'config'] as const)('withholds acceptance after %s CAS changes', async kind => {
    const f = await fixture()
    await writeFile(join(f.cwd, 'config.json'), '{}')
    f.context.configFiles = ['config.json']
    f.respond(async request => {
      if (kind === 'source') await writeFile(join(f.cwd, 'source.json'), '{"hello":"Changed"}')
      if (kind === 'output') await writeFile(join(f.cwd, 'out/de.json'), '{"hello":"Human"}')
      if (kind === 'lock') { const lock = await f.lock(); lock.revision++; await writeFile(join(f.cwd, '.lexaflow-lock.json'), serializeGroupLock(lock)) }
      if (kind === 'config') await writeFile(join(f.cwd, 'config.json'), '{"changed":true}')
      return confirmed(request)
    })
    const result = await reviewGroupedMessages(f.context, unchangedOptions())
    expect(result.locales[0]).toMatchObject({ unchanged: 0, corrected: 0, dropped: 1 })
    expect(result.diagnostics[0]?.code).toBe(kind === 'lock' ? 'LOCK_CHANGED' : kind === 'output' ? 'OUTPUT_CHANGED' : 'SOURCE_CHANGED')
    expect((await f.lock()).groups['["",["hello"]]']?.targets.de?.reviewed).toBeUndefined()
  })

  it('durable commit cleanup failure counts once, stops and recovers on next mutating run', async () => {
    const f = await fixture(undefined, { targetLocales: ['de', 'fr'] })
    f.context.transactionBarrier = point => { if (point === 'committed') throw new Error('Cleanup failed') }
    const result = await reviewGroupedMessages(f.context, unchangedOptions())
    expect(result.locales[0]?.unchanged).toBe(1)
    expect(result.locales[1]).toMatchObject({ reviewed: 0, notSent: 1 })
    expect(result.diagnostics.some(diagnostic => diagnostic.code === 'RECOVERY_REQUIRED')).toBe(true)
    expect(await readFile(transactionJournalPath(join(f.cwd, '.lexaflow-lock.json')), 'utf8')).toContain('committed')
    delete f.context.transactionBarrier
    expect((await reviewGroupedMessages(f.context, unchangedOptions())).locales[0]?.skipped.reviewed).toBe(1)
  })

  it('rejects canonical output/source aliases before constructing a provider', async () => {
    const f = await fixture()
    await rm(join(f.cwd, 'out/de.json'))
    await symlink(join(f.cwd, 'source.json'), join(f.cwd, 'out/de.json'))
    await expect(reviewGroupedMessages(f.context, unchangedOptions())).rejects.toThrow('collide')
    expect(f.createAdapter).not.toHaveBeenCalled()
  })
  it('selects leftover info by default, other info only explicitly, and obeys minimum severity', async () => {
    const f = await fixture(undefined, { qa: { severity: { unchanged: 'info', leftover: 'off' } } })
    expect((await reviewGroupedMessages(f.context, { dry: true })).locales[0]?.selected).toBe(0)
    expect((await reviewGroupedMessages(f.context, { ...unchangedOptions(), dry: true })).locales[0]?.toReview).toBe(1)
    expect((await reviewGroupedMessages(f.context, { ...unchangedOptions(), minSeverity: 'warning', dry: true })).locales[0]?.selected).toBe(0)
    const leftover = await fixture()
    await machineOutput(leftover, { hello: 'Bitte settings öffnen' })
    expect((await leftover.qa()).findings.some(finding => finding.check === 'leftover' && finding.severity === 'info')).toBe(true)
    expect((await reviewGroupedMessages(leftover.context, { dry: true })).locales[0]?.toReview).toBe(1)
    expect((await reviewGroupedMessages(leftover.context, { dry: true, minSeverity: 'warning' })).locales[0]?.selected).toBe(0)
  })

  it.each(['warning', 'info'] as const)('accepts existing script %s only with selected checks, then remembers it', async severity => {
    const f = await fixture(undefined, { qa: { severity: { script: severity } } })
    await machineOutput(f, { hello: 'Einstellungen Ж öffnen' })
    expect((await reviewGroupedMessages(f.context, { dry: true })).locales[0]?.selected).toBe(severity === 'warning' ? 1 : 0)
    expect((await reviewGroupedMessages(f.context, { checks: ['script'], dry: true, minSeverity: 'warning' })).locales[0]?.selected).toBe(severity === 'warning' ? 1 : 0)
    const before = await f.bytes()
    expect((await reviewGroupedMessages(f.context, { checks: ['script'] })).locales[0]?.unchanged).toBe(1)
    expect(await f.bytes()).toBe(before)
    expect((await f.qa()).findings.some(finding => finding.check === 'script' && finding.reviewed)).toBe(true)
  })

  it.each(['info', 'off'] as const)('generated script corrections enforce %s guard policy', async severity => {
    const f = await fixture(undefined, { qa: { severity: { script: severity } } })
    f.respond(request => ({ ...confirmed(request), confirmedIds: [], corrections: request.texts.map(text => ({ id: text.id, translatedValue: 'Einstellungen Ж öffnen' })) }))
    const result = await reviewGroupedMessages(f.context, unchangedOptions())
    expect(result.locales[0]?.corrected).toBe(severity === 'off' ? 1 : 0)
    expect(result.locales[0]?.dropped).toBe(severity === 'off' ? 0 : 1)
  })

  it.each(['warning', 'info'] as const)('preserves plural-forms %s selection and unchanged acceptance', async severity => {
    const f = await fixture({ count: '{{count}} invoice waiting for payment | {{count}} invoices waiting for payment' }, { qa: { severity: { 'plural-forms': severity } } })
    await machineOutput(f, { count: '{count} Rechnung wartet auf Zahlung | {count}' })
    expect((await f.qa()).findings.some(finding => finding.check === 'plural-forms')).toBe(true)
    expect((await reviewGroupedMessages(f.context, { dry: true, checks: ['plural-forms'], minSeverity: 'warning' })).locales[0]?.selected).toBe(severity === 'warning' ? 1 : 0)
    expect((await reviewGroupedMessages(f.context, { checks: ['plural-forms'] })).locales[0]?.unchanged).toBe(1)
    expect((await f.qa()).findings.some(finding => finding.check === 'plural-forms' && finding.reviewed)).toBe(true)
    expect((await reviewGroupedMessages(f.context, { checks: ['plural-forms'], recheck: true })).locales[0]?.unchanged).toBe(1)
  })

  it('projects structured target categories and all source tokens into one safe group request', async () => {
    const f = await fixture({ count: { $one: 'One {{name}} invoice', $other: '{{count}} invoices for {{name}} @ home' } }, { targetLocales: ['ru'], output: { pipePlurals: 'cldr', pluralForms: { ru: ['one', 'few', 'many', 'other'] } } })
    f.respond(request => {
      expect(request.texts).toHaveLength(1)
      const item = request.texts[0]
      expect(item?.pipePluralCategories).toEqual(['one', 'few', 'many', 'other'])
      expect(item?.pipePluralForms).toBe(4)
      expect(item?.value).toContain('One <x id="1">name</x> invoice | <x id="2">count</x> invoices')
      expect(item?.value.match(/invoices/g)).toHaveLength(3)
      expect(item?.translation).toContain('@ home')
      return confirmed(request)
    })
    const result = await reviewGroupedMessages(f.context, { checks: ['leftover'], locales: ['ru'] })
    expect(result.locales[0]).toMatchObject({ selected: 1, toReview: 1, reviewed: 1, unchanged: 1 })
  })

  it('rejects a malformed pipe correction as a whole group', async () => {
    const f = await fixture({ count: { $one: '{{count}} setting', $other: '{{count}} settings' } })
    const before = await f.bytes()
    const lock = await f.bytes('.lexaflow-lock.json')
    f.respond(request => ({ ...confirmed(request), confirmedIds: [], corrections: request.texts.map(text => ({ id: text.id, translatedValue: '<x id="1">count</x> Einstellung | ' })) }))
    expect((await reviewGroupedMessages(f.context, unchangedOptions())).locales[0]).toMatchObject({ corrected: 0, dropped: 1 })
    expect(await f.bytes()).toBe(before)
    expect(await f.bytes('.lexaflow-lock.json')).toBe(lock)
  })

  it('keeps count-message collapse and canonical categories during corrections', async () => {
    const f = await fixture({ count: '{{count}} items' }, { output: { pipePlurals: 'cldr' } })
    f.respond(request => {
      expect(request.texts[0]).toMatchObject({ countMessage: true, pipePluralForms: 2, pipePluralCategories: ['one', 'other'] })
      return { ...confirmed(request), confirmedIds: [], corrections: request.texts.map(text => ({ id: text.id, translatedValue: '<x id="1">count</x> Einträge | <x id="1">count</x> Einträge' })) }
    })
    expect((await reviewGroupedMessages(f.context, unchangedOptions())).locales[0]?.corrected).toBe(1)
    expect(await f.output()).toEqual({ count: '{count} Einträge' })
  })

  it('corrects and remembers an omitted-other count collapse through the real adapter and group gate', async () => {
    const ai = { provider: 'google', glossary: { pl: { Total: 'Suma' } } }
    // A display-only count label stays one form unless $countMessage marks it
    const f = await fixture({ total: { $value: 'Total: {{count}}', $countMessage: true } }, { targetLocales: ['pl'], output: { pipePlurals: 'cldr', pluralForms: { pl: ['one', 'few', 'many'] } },
      ai })
    const model = scriptedModel([{ json: { confirmedIds: [], corrections: [{ id: '1', text: '',
      forms: [{ category: 'other', text: 'Suma: <x id="1">count</x>' }], reason: 'Use the glossary' }] } }])
    const context: GroupedReviewContext = { ...f.context, createAdapter: () => new AiAdapter(AiConfigSchema.parse({ ...ai, apiKey: 'fixture' }),
      translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model, reviewModel: model, pipePlurals: true, pipePluralCategories: true, protectVueI18nSyntax: true }) }
    const first = await reviewGroupedMessages(context, { checks: ['glossary'] })
    expect(first.locales[0]).toMatchObject({ toReview: 1, corrected: 1, dropped: 0, failed: 0 })
    expect(first.correctedIds.pl).toEqual(['["",["total"]]'])
    expect(await f.output('pl')).toEqual({ total: 'Suma: {count}' })
    expect((await f.lock()).groups['["",["total"]]']?.targets.pl?.reviewed?.checks).toContain('glossary')
    await reviewGroupedMessages(context, { checks: ['glossary'] })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('passes matching term notes/forms through real standalone review and offline payload estimates', async () => {
    const f = await fixture({ mouse: 'Move the mouse', tree: 'Plant a tree' }, { adapter: 'ai', ai: { provider: 'google', batchSize: 1, termNotes: { mice: { note: 'the pointing device, never the animal', forms: ['mouse'] } } } })
    const reviewModel = scriptedModel([{ json: { confirmedIds: ['1'], corrections: [] } }, { json: { confirmedIds: ['1'], corrections: [] } }])
    const context: GroupedReviewContext = { ...f.context, createAdapter: config => new AiAdapter(AiConfigSchema.parse({ ...config.ai, apiKey: 'not-a-real-key' }),
      translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model: reviewModel, reviewModel, pipePlurals: true, protectVueI18nSyntax: true }) }
    expect((await reviewGroupedMessages(context, unchangedOptions())).locales[0]?.unchanged).toBe(2)
    const prompts = reviewModel.doGenerateCalls.map(call => JSON.stringify(call.prompt))
    expect(prompts.filter(prompt => prompt.includes('the pointing device, never the animal'))).toHaveLength(1)
    expect(prompts.find(prompt => prompt.includes('Plant a tree'))).not.toContain('noteRule')
    const measured: string[] = []
    const estimateOffline: NonNullable<GroupedReviewContext['estimateOffline']> = (request, config) => estimateAiReview(request, {
      config: AiConfigSchema.parse(config.ai), model: 'mock', countTokens: text => { measured.push(text); return text.length }, priceLookup: () => null,
    })
    await reviewGroupedMessages({ ...context, estimateOffline }, { ...unchangedOptions(), recheck: true, dry: true })
    expect(measured.some(text => text.includes('the pointing device, never the animal'))).toBe(true)
    measured.splice(0)
    await reviewGroupedMessages({ ...context, config: { ...f.config, ai: { provider: 'google', termNotes: { unrelated: 'never included' } } }, estimateOffline }, { ...unchangedOptions(), recheck: true, dry: true })
    const noMatch = [...measured]
    measured.splice(0)
    await reviewGroupedMessages({ ...context, config: { ...f.config, ai: { provider: 'google' } }, estimateOffline }, { ...unchangedOptions(), recheck: true, dry: true })
    expect(measured).toEqual(noMatch)
  })

  it('preserves distinct existing translations when identical sources reach built-in dedupe', async () => {
    const f = await fixture({ first: 'Open settings', second: 'Open settings' }, { qa: { severity: { length: 'warning' }, lengthRatio: { min: 0.9, max: 1.1 } } })
    await machineOutput(f, { first: 'Menü', second: 'Öffnen' })
    const model = scriptedModel([{ json: { confirmedIds: ['1', '2'], corrections: [] } }])
    const context: GroupedReviewContext = { ...f.context, createAdapter: () => new AiAdapter(AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key' }),
      translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model, reviewModel: model, pipePlurals: true, protectVueI18nSyntax: true }) }
    expect((await reviewGroupedMessages(context, { checks: ['length'] })).locales[0]?.unchanged).toBe(2)
    expect(model.doGenerateCalls).toHaveLength(1)
    const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt)
    expect(prompt).toContain('Menü')
    expect(prompt).toContain('Öffnen')
  })

  it('structural safety survives baselines and cannot be accepted through review memory', async () => {
    const f = await fixture({ hello: 'Open {{name}} settings' })
    const value = 'Open settings'
    await writeFile(join(f.cwd, 'out/de.json'), JSON.stringify({ hello: value }))
    const lock = await f.lock()
    const target = lock.groups['["",["hello"]]']?.targets.de
    if (!target) throw new Error('Missing state')
    target.valueHash = createHash('sha256').update(value).digest('hex')
    await writeFile(join(f.cwd, '.lexaflow-lock.json'), serializeGroupLock(lock))
    const structural = (await f.qa()).findings.filter(finding => finding.check === 'placeholders')
    expect(structural).not.toHaveLength(0)
    const baseline = parseQaBaseline(serializeQaBaseline(structural))
    const result = await reviewGroupedMessages(f.context, { checks: ['unchanged'], baseline, recheck: true })
    expect(result.locales[0]).toMatchObject({ selected: 1, toReview: 0, skipped: { structural: 1 } })
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect((await f.lock()).groups['["",["hello"]]']?.targets.de?.reviewed).toBeUndefined()
  })

  it('preserves unrelated complete array values and unknown fields on a scoped correction', async () => {
    const f = await fixture({ rows: [{ title: 'Open settings' }, { title: 'Close settings' }] })
    const state = await f.lock()
    f.respond(request => ({ ...confirmed(request), confirmedIds: [], corrections: request.texts.map(text => ({ id: text.id, translatedValue: 'Einstellungen öffnen' })) }))
    expect((await reviewGroupedMessages(f.context, { ...unchangedOptions(), keys: 'rows.0.title' })).locales[0]?.corrected).toBe(1)
    expect(await f.output()).toEqual({ rows: [{ title: 'Einstellungen öffnen' }, { title: 'Close settings' }] })
    expect((await f.lock()).groups['["",["rows",1,"title"]]']).toEqual(state.groups['["",["rows",1,"title"]]'])
  })

  it('withholds changed source dependencies while an unrelated output file can progress', async () => {
    const f = await fixture()
    await writeFile(join(f.cwd, 'second.json'), '{"other":"Close settings"}')
    const context = { ...f.context, config: { ...f.config, output: { path: '{outputDir}/{locale}/{namespace}.json' } },
      sources: [{ file: 'source.json', namespace: 'a' }, { file: 'second.json', namespace: 'b' }] }
    await rm(join(f.cwd, '.lexaflow-lock.json'))
    await runGroupedPipeline({ ...pipelineContext(context), adapter: f.adapter })
    f.respond(async request => {
      await writeFile(join(f.cwd, 'source.json'), '{"hello":"Changed source"}')
      return { ...confirmed(request), confirmedIds: [], corrections: request.texts.map(text => ({ id: text.id, translatedValue: 'Einstellungen öffnen' })) }
    })
    const result = await reviewGroupedMessages(context, unchangedOptions())
    expect(result.locales[0]).toMatchObject({ corrected: 1, dropped: 1 })
    expect(result.correctedIds.de).toEqual(['["b",["other"]]'])
    expect(JSON.parse(await readFile(join(f.cwd, 'out/de/a.json'), 'utf8'))).toEqual({ hello: 'Open settings' })
    expect(JSON.parse(await readFile(join(f.cwd, 'out/de/b.json'), 'utf8'))).toEqual({ other: 'Einstellungen öffnen' })
  })

  it('an unchanged count confirmation preserves the existing full-pipe bytes', async () => {
    const f = await fixture({ count: '{{count}} items' }, { output: { pipePlurals: 'cldr' } })
    await machineOutput(f, { count: '{count} items | {count} items' })
    const before = await f.bytes()
    expect((await reviewGroupedMessages(f.context, { checks: ['leftover'] })).locales[0]).toMatchObject({ unchanged: 1, corrected: 0 })
    expect(await f.bytes()).toBe(before)
  })

  it('records only checks actually sent after baseline filtering', async () => {
    const f = await fixture(undefined, { ai: { provider: 'google', glossary: { de: { settings: 'Einstellungen' } } } })
    const glossary = (await f.qa()).findings.filter(finding => finding.check === 'glossary')
    expect(glossary).not.toHaveLength(0)
    const baseline = parseQaBaseline(serializeQaBaseline(glossary))
    await reviewGroupedMessages(f.context, { checks: ['glossary', 'unchanged'], baseline })
    expect(f.calls[0]?.texts[0]?.flags.every(flag => flag.startsWith('unchanged:'))).toBe(true)
    expect((await f.lock()).groups['["",["hello"]]']?.targets.de?.reviewed?.checks).toEqual(['unchanged'])
    expect((await reviewGroupedMessages(f.context, { checks: ['glossary'] })).locales[0]?.toReview).toBe(1)
  })

  it('projects opaque pipe branches before built-in review token verification', async () => {
    const f = await fixture({ count: 'One {{name}} invoice | {{count}} invoices' }, { targetLocales: ['ja'], output: { pipePlurals: 'cldr' } })
    await machineOutput(f, { count: '{count} invoices' }, 'ja')
    const model = scriptedModel([{ json: { confirmedIds: [], corrections: [{ id: '1', text: '<x id="1">count</x> 件の請求書', reason: 'Translate the count label' }] } }])
    const context: GroupedReviewContext = { ...f.context, createAdapter: () => new AiAdapter(AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key' }),
      translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model, reviewModel: model, pipePlurals: true, protectVueI18nSyntax: true }) }
    const result = await reviewGroupedMessages(context, { checks: ['leftover'] })
    expect(result.locales[0]).toMatchObject({ toReview: 1, corrected: 1, dropped: 0 })
    expect(await f.output('ja')).toEqual({ count: '{count} 件の請求書' })
    const user = model.doGenerateCalls[0]?.prompt.flatMap(message => message.role === 'user' ? message.content : [])
      .flatMap(part => part.type === 'text' ? [part.text] : []).join('')
    const payload = z.object({ items: z.array(z.object({ source: z.string() })) }).parse(JSON.parse(user ?? '{}'))
    expect(payload.items[0]?.source).toBe('<x id="1">count</x> invoices')
  })

  it.each(['Eine | Andere', 'Eine | Zu lange'] as const)('applies plural max length per form through built-in review: %s', async value => {
    const f = await fixture({ count: { $one: 'First', $other: 'Others', $maxLength: 6 } })
    const before = await f.bytes()
    const model = scriptedModel([{ json: { confirmedIds: [], corrections: [{ id: '1', text: '', forms: value.split(' | ').map((text, index) => ({ category: index === 0 ? 'one' : 'other', text })), reason: 'Translate the label' }] } }])
    const context: GroupedReviewContext = { ...f.context, createAdapter: () => new AiAdapter(AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key' }),
      translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model, reviewModel: model, pipePlurals: true, protectVueI18nSyntax: true }) }
    const result = await reviewGroupedMessages(context, { checks: ['unchanged'] })
    if (value === 'Eine | Andere') {
      expect(result.locales[0]).toMatchObject({ corrected: 1, dropped: 0 })
      expect(await f.output()).toEqual({ count: value })
    } else {
      expect(result.locales[0]).toMatchObject({ corrected: 0, dropped: 1 })
      expect(result.diagnostics.some(diagnostic => diagnostic.code === 'MESSAGE_MAX_LENGTH')).toBe(true)
      expect(await f.bytes()).toBe(before)
    }
  })

  it('returns safe partial results when a later locale fails before journaling', async () => {
    const f = await fixture(undefined, { targetLocales: ['de', 'fr', 'es'] })
    f.respond(request => ({ ...confirmed(request), usage: estimate, confirmedIds: [], corrections: request.texts.map(text => ({ id: text.id, translatedValue: 'Einstellungen öffnen' })) }))
    const secondBefore = await f.bytes('out/fr.json')
    f.context.transactionBarrier = (point, journal) => { if (point === 'staged' && journal.locale === 'fr') throw new Error('Sensitive internal failure') }
    const result = await reviewGroupedMessages(f.context, unchangedOptions())
    expect(result.locales[0]).toMatchObject({ corrected: 1, reviewed: 1 })
    expect(result.locales[1]).toMatchObject({ corrected: 0, dropped: 1, reviewed: 1 })
    expect(result.locales[2]).toMatchObject({ corrected: 0, reviewed: 0, notSent: 1 })
    expect(result.correctedIds.de).toEqual(['["",["hello"]]'])
    expect(result.usage?.total.requests).toBe(2)
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'TRANSACTION_FAILED', locale: 'fr', severity: 'error' })]))
    expect(JSON.stringify(result)).not.toContain('Sensitive internal failure')
    expect(await f.bytes('out/fr.json')).toBe(secondBefore)
    expect(await f.output()).toEqual({ hello: 'Einstellungen öffnen' })
    expect(f.calls).toHaveLength(2)
  })

})
