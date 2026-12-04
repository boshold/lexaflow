import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { composeGroupEngine, GroupEngineError } from '../../src/api/group-engine.js'
import { ExecutionStoppedError } from '../../src/core/execution-control.js'
import { createGroupedTranslationService, runGroupedPipeline, type GroupedPipelineContext } from '../../src/core/grouped-pipeline.js'
import { parseGroupLock } from '../../src/lock/v8-codec.js'
import type { TranslationAdapter, TranslateBatchRequest, TranslateBatchResult } from '../../src/types/adapter.js'
import type { GroupEngineServices } from '../../src/types/group-engine.js'
import { commitGroupTransaction } from '../../src/lock/transaction.js'
import { MockLanguageModelV4 } from 'ai/test'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { outputItems } from '../unit/adapters/ai/forms.js'
import { estimateAiRequest } from '../../src/adapters/ai/estimate.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'
import { translationConfig } from '../support/config.js'

const directories: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true })
})
async function fixture(source: unknown, overrides: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(resolve('.grouped-pipeline-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify(source))
  const config = { sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'fake', ...overrides }
  const calls: TranslateBatchRequest[] = []
  const adapter: TranslationAdapter = {
    name: 'fake', checkStatus: vi.fn(async () => ({ available: true })), validateConfig: vi.fn(),
    translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async request => {
      calls.push(request)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }
    }),
  }
  const createAdapter = vi.fn(() => adapter)
  const context: GroupedPipelineContext = { config, sources: [{ file: 'source.json', namespace: '' }], cwd, createAdapter }
  const read = async (file = 'out/de.json') => z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(join(cwd, file), 'utf8')))
  const lock = async () => parseGroupLock(await readFile(join(cwd, '.lexaflow-lock.json'), 'utf8'), join(cwd, '.lexaflow-lock.json'))
  const respond = (run: (request: TranslateBatchRequest) => Promise<TranslateBatchResult> | TranslateBatchResult) => {
    adapter.translateBatch = vi.fn(async request => { calls.push(request); return run(request) })
  }
  return { cwd, config, context, calls, adapter, createAdapter, read, lock, respond }
}

describe('internal grouped translation pipeline', () => {
  it('stops capped DeepL work before preflight, dispatch, or durable writes', async () => {
    const f = await fixture({ greeting: 'Hello' }, { adapter: 'deepl', translation: { maxCost: 0.000000001 } })
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: 0, pending: 1, stopped: { reason: 'budget' } })
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect((await readdir(f.cwd)).toSorted()).toEqual(['out', 'source.json'])
    expect(await readdir(join(f.cwd, 'out'))).toEqual([])
    expect(await runGroupedPipeline(f.context, { check: true })).toMatchObject({ pending: 1 })
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('reports confirmed DeepL characters and permits capped runs without provider work', async () => {
    const f = await fixture({ greeting: 'Hello' }, { adapter: 'deepl', targetLocales: ['de', 'fr'] })
    f.respond(request => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: `Translated ${text.value}` })),
      billedCharacters: request.targetLocale === 'de' ? 5 : 6,
    }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 2, billedCharacters: 11 })
    f.createAdapter.mockClear()
    const noWork = await runGroupedPipeline(f.context, { maxCost: 0 })
    expect(noWork).toMatchObject({ translated: 0, pending: 0 })
    expect(noWork.stopped).toBeUndefined()
    expect(noWork.billedCharacters).toBeUndefined()
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('keeps completed locales and stops dispatching after a fatal billing response', async () => {
    const f = await fixture({ greeting: 'Hello' }, { targetLocales: ['de', 'fr', 'pl'] })
    f.respond(request => request.targetLocale === 'de'
      ? { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Hallo' })) }
      : { translations: [], aborted: { reason: 'fatal', message: 'mistral: HTTP 402 Payment Required' } })
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: 1, pending: 2, stopped: { reason: 'fatal' } })
    expect(f.calls.map(call => call.targetLocale)).toEqual(['de', 'fr'])
    expect(await f.read()).toEqual({ greeting: 'Hallo' })
  })

  it('keeps existing and missing translations pending after unresolved meaning, including a forced refresh', async () => {
    const f = await fixture({ existing: 'Original' })
    await runGroupedPipeline(f.context)
    await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ existing: 'Original', missing: 'New' }))
    f.respond(request => ({ translations: [], unresolvedMeaning: request.texts.map(text => ({ id: text.id, reason: 'permission' })) }))
    const result = await runGroupedPipeline(f.context, { force: true })
    expect(result).toMatchObject({ translated: 0, pending: 2, diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: 'MEANING_UNRESOLVED', key: 'existing', locale: 'de' }),
      expect.objectContaining({ code: 'MEANING_UNRESOLVED', key: 'missing', locale: 'de' }),
    ]) })
    expect(await f.read()).toEqual({ existing: 'DE Original' })
    const check = await runGroupedPipeline(f.context, { check: true })
    expect(check.pendingGroups).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'existing', reason: 'meaning' }),
      expect.objectContaining({ key: 'missing', reason: 'missing' }),
    ]))
    f.respond(request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Geprüft' })) }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 2, pending: 0 })
    expect(await runGroupedPipeline(f.context, { check: true })).toMatchObject({ pending: 0 })
  })

  it('binds translation through the injected facade; rerun is provider-free and byte-stable', async () => {
    const f = await fixture({ hello: 'Hello {{name}}' })
    const unavailable = async (): Promise<never> => { throw new Error('Unimplemented service') }
    const services: GroupEngineServices = { translate: createGroupedTranslationService(f.context), validate: unavailable, status: unavailable,
      qa: unavailable, review: unavailable, adopt: unavailable, suggestGlossary: unavailable, mergeLocks: unavailable, watch: unavailable, async stopWatch() {} }
    const engine = composeGroupEngine(services)
    expect(f.createAdapter).not.toHaveBeenCalled()
    const first = await engine.translate()
    expect(first).toMatchObject({ translated: 1, pending: 0, failed: 0, sourceFilesWritten: 1, toTranslate: 0 })
    expect(await f.read()).toEqual({ hello: 'DE Hello {name}' })
    expect(await f.read('out/en.json')).toEqual({ hello: 'Hello {name}' })
    const before = await readFile(join(f.cwd, 'out/de.json'))
    f.createAdapter.mockClear()
    expect(await engine.translate()).toMatchObject({ translated: 0, pending: 0, sourceFilesWritten: 0 })
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await readFile(join(f.cwd, 'out/de.json'))).toEqual(before)
    expect(await readdir(f.cwd)).toEqual(expect.arrayContaining(['source.json', 'out', '.lexaflow-lock.json']))
  })

  it.each(['check', 'dry'] as const)('%s has no provider, guards, output, journal or lock', async mode => {
    const f = await fixture({ hello: 'Hello' })
    const before = await readdir(f.cwd)
    expect(await runGroupedPipeline(f.context, { [mode]: true })).toMatchObject({ translated: 0, pending: 1, toTranslate: 1, sourceFilesWritten: 0 })
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await readdir(f.cwd)).toEqual(before)
  })

  it('copies raw and exact authored blank values without constructing an adapter', async () => {
    const f = await fixture({ blank: ' \n ', raw: { $raw: true, $value: 'Brand {{name}}' } })
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 2, pending: 0 })
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await f.read()).toEqual({ blank: ' \n ', raw: 'Brand {name}' })
  })

  it('sends exact i18next variants without Vue fields and admits answers by known member ID', async () => {
    const f = await fixture({
      count: { $context: 'Loan counter', $example: '2 files', $note: 'Keep it short', $maxLength: 24,
        '$female.$one': 'File', '$female.$other': '{{count}} files' },
      plain: 'Open | close',
      raw: { $raw: true, $value: 'Brand' },
    }, { outputFormat: 'i18next', targetLocales: ['pl'] })
    const deadlineAt = Date.now() + 60_000
    f.respond(request => {
      const plain = request.texts.find(item => item.key === 'plain')
      if (!plain || !request.admit) throw new Error('Missing plain request or admission callback')
      expect([...request.admit(new Map([['unrequested', 'Ignored'], [plain.id, 'Open | close']]), 'translation').keys()])
        .toEqual([plain.id])
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }
    })
    const result = await runGroupedPipeline(f.context, { deadlineAt, shutdownTimeoutMs: 240 })
    expect(result.errors).toEqual([])
    expect(f.calls).toHaveLength(1)
    const request = f.calls[0]!
    expect(request).toMatchObject({ sourceLocale: 'en', targetLocale: 'pl', skipReview: false, deadlineAt, shutdownTimeoutMs: 240 })
    expect(request.signal).toBeInstanceOf(AbortSignal)
    expect(request).not.toHaveProperty('batch')
    expect(new Set(request.texts.map(text => text.id)).size).toBe(request.texts.length)
    const metadata = { key: 'count', context: 'Loan counter', example: '2 files', note: 'Keep it short', maxLength: 24, contextVariant: 'female' }
    const pluralText = '<x id="1">count</x> files'
    expect(request.texts.map(({ id: _id, ...text }) => text)).toEqual(expect.arrayContaining([
      { ...metadata, value: pluralText, pluralForm: 'few', generated: true },
      { ...metadata, value: pluralText, pluralForm: 'many', generated: true },
      { ...metadata, value: 'File', pluralForm: 'one' },
      { ...metadata, value: pluralText, pluralForm: 'other' },
      { key: 'plain', value: 'Open | close' },
    ]))
    expect(request.texts).toHaveLength(5)
    expect(Object.keys(request.texts.find(text => text.key === 'plain') ?? {}).toSorted()).toEqual(['id', 'key', 'value'])
    expect(request.targetPluralForms?.toSorted()).toEqual(['few', 'many', 'one', 'other'])
  })

  it('passes count profiles to the adapter without turning plain messages into count messages', async () => {
    const f = await fixture({
      plain: 'Open',
      count: { $value: '{{amount}} files', $countMessage: true },
      plural: { $one: 'One file', $other: '{{amount}} files' },
    }, { output: { pipePlurals: 'cldr', countVariables: ['amount'] } })
    f.respond(request => {
      const count = request.texts.find(item => item.key === 'count')
      if (!count || !request.admit) throw new Error('Missing count request or admission callback')
      const accepted = request.admit(new Map([[count.id, count.value]]), 'review').get(count.id)
      expect(accepted).toEqual({ ok: true, value: '{amount} files' })
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }
    })
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 3, pending: 0, failed: 0 })
    const request = f.calls[0]!
    const plain = request.texts.find(text => text.key === 'plain')
    expect(plain).toMatchObject({ value: 'Open', pipePluralForms: 1, countVariables: ['amount'] })
    expect(plain).not.toHaveProperty('countMessage')
    expect(plain).not.toHaveProperty('pipePluralCategories')
    const count = request.texts.find(text => text.key === 'count')
    expect(count).toMatchObject({ value: '<x id="1">amount</x> files', countMessage: true, countVariables: ['amount'],
      pipePluralForms: 2, pipePluralCategories: ['one', 'other'], pluralProfile: { locale: 'de', categories: ['one', 'other'] } })
    expect(request.texts.filter(text => text.key === 'plural').map(text => [text.pluralForm, text.pluralFormIndex])).toEqual([
      ['one', 0], ['other', 1],
    ])
    for (const plural of request.texts.filter(text => text.key === 'plural')) expect(plural).not.toHaveProperty('pipePluralForms')
    expect(request.targetPluralForms).toEqual(['one', 'other'])
  })

  it.each(['Broken {', 'Broken }', 'Broken @:', "Broken {'unclosed}"])(
    'rejects malformed authored raw syntax %j before changing output or state', async value => {
      const f = await fixture({ message: { $raw: true, $value: 'Brand {{name}}' } })
      await runGroupedPipeline(f.context)
      const files = ['out/en.json', 'out/de.json', '.lexaflow-lock.json']
      const before = await Promise.all(files.map(file => readFile(join(f.cwd, file))))
      await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ message: { $raw: true, $value: value } }))
      await expect(runGroupedPipeline(f.context)).rejects.toMatchObject({ code: 'SOURCE_INVALID', exitCode: 1 })
      expect(f.createAdapter).not.toHaveBeenCalled()
      expect(await Promise.all(files.map(file => readFile(join(f.cwd, file))))).toEqual(before)
    },
  )

  it('joins by opaque source member IDs despite shuffled responses and identical display keys', async () => {
    const f = await fixture({ welcome: { $male: 'Hello man', $female: 'Hello woman' }, count: { $one: '{{count}} item', $other: '{{count}} items' } })
    f.respond(request => ({ translations: [...request.texts].reverse().map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 3, pending: 0 })
    expect(await f.read()).toMatchObject({ count: 'DE {count} item | DE {count} items', welcome: { male: 'DE Hello man', female: 'DE Hello woman' } })
  })

  it('withholds a whole plural leaf/state for a missing member while unrelated groups commit', async () => {
    const f = await fixture({ count: { $one: '{{count}} item', $other: '{{count}} items' }, hello: 'Hello' })
    await runGroupedPipeline(f.context)
    const before = await f.read()
    const old = await f.lock()
    f.respond(request => ({ translations: request.texts.filter(text => text.pluralForm !== 'other').map(text => ({ id: text.id, translatedValue: `NEW ${text.value}` })) }))
    expect(await runGroupedPipeline(f.context, { force: true })).toMatchObject({ translated: 1, failed: 1, pending: 0, toTranslate: 1 })
    expect((await f.read()).count).toBe(before.count)
    expect((await f.read()).hello).toBe('NEW Hello')
    expect((await f.lock()).groups['["",["count"]]']).toEqual(old.groups['["",["count"]]'])
  })

  it.each(['duplicate', 'unknown', 'missing'] as const)('refuses %s response IDs without advancing their state', async kind => {
    const f = await fixture({ hello: 'Hello' })
    f.respond(request => {
      const text = request.texts[0]
      if (!text) throw new Error('Expected request')
      const item = { id: text.id, translatedValue: 'Hallo' }
      return { translations: kind === 'missing' ? [] : kind === 'duplicate' ? [item, item] : [item, { ...item, id: 'unknown' }] }
    })
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 0, pending: 1, failed: 1 })
    expect((await f.lock()).groups).toEqual({})
    await expect(readFile(join(f.cwd, 'out/de.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('strict missing preserves every present leaf including invalid blanks', async () => {
    const f = await fixture({ existing: 'Existing', bad: 'Valid', missing: 'Missing' })
    await runGroupedPipeline(f.context)
    await writeFile(join(f.cwd, 'out/de.json'), JSON.stringify({ existing: 'Human', bad: '', unknown: 'Keep' }))
    f.calls.splice(0)
    const result = await runGroupedPipeline(f.context, { mode: 'missing' })
    expect(result).toMatchObject({ translated: 1, pending: 0, invalid: 1 })
    expect(f.calls.flatMap(call => call.texts).map(text => text.key)).toEqual(['missing'])
    expect(await f.read()).toEqual({ existing: 'Human', bad: '', unknown: 'Keep', missing: 'DE Missing' })
  })

  it('preserves untracked and hand-edited values by default; explicit replacement refreshes', async () => {
    const f = await fixture({ tracked: 'Tracked', other: 'Other' })
    await runGroupedPipeline(f.context)
    await writeFile(join(f.cwd, 'out/de.json'), JSON.stringify({ tracked: 'My edit', other: 'DE Other', unknown: 'Keep' }))
    const preserved = await runGroupedPipeline(f.context)
    expect(preserved).toMatchObject({ translated: 0, protected: 1, pending: 1 })
    expect((await f.lock()).groups['["",["tracked"]]']?.targets.de?.origin).toBe('human')
    expect(await runGroupedPipeline(f.context, { force: true, humanEdits: 'replace' })).toMatchObject({ translated: 2, pending: 0 })
    expect((await f.read()).unknown).toBe('Keep')
  })

  it('includeAdopted explicitly replaces human baselines and rejects explicit preserve', async () => {
    const f = await fixture({ hello: 'Hello' })
    await runGroupedPipeline(f.context)
    await writeFile(join(f.cwd, 'out/de.json'), '{"hello":"Human edit"}')
    await runGroupedPipeline(f.context)
    expect(await runGroupedPipeline(f.context, { force: true, includeAdopted: true })).toMatchObject({ translated: 1, pending: 0 })
    await expect(runGroupedPipeline(f.context, { force: true, includeAdopted: true, humanEdits: 'preserve' })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' })
  })

  it('keeps scoped reset atomic with second-locale acceptance on an output conflict', async () => {
    const f = await fixture({ hello: 'Hello' }, { targetLocales: ['de', 'fr'], handWrittenLocales: ['fr'] })
    await runGroupedPipeline(f.context)
    const lockFile = join(f.cwd, '.lexaflow-lock.json')
    const lockBefore = await readFile(lockFile)
    const germanBefore = await readFile(join(f.cwd, 'out/de.json'))
    const edited = '{"hello":"Concurrent French edit"}\n'
    const stagedLocales: (string | null)[] = []
    f.context.transactionBarrier = async (point, journal) => {
      if (point !== 'staged') return
      stagedLocales.push(journal.locale)
      if (journal.locale === 'fr') await writeFile(join(f.cwd, 'out/fr.json'), edited)
    }
    const result = await runGroupedPipeline(f.context, { resetLock: true, locales: ['fr'] })
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'SOURCE_CHANGED' })]))
    expect(stagedLocales).toEqual(['fr'])
    expect(await readFile(lockFile)).toEqual(lockBefore)
    expect(await readFile(join(f.cwd, 'out/de.json'))).toEqual(germanBefore)
    expect(await readFile(join(f.cwd, 'out/fr.json'), 'utf8')).toBe(edited)
  })

  it.each(['typed output conflict', 'filesystem error', 'generic error'] as const)('isolates a locale transaction on %s', async cause => {
    const f = await fixture({ hello: 'Hello' }, { targetLocales: ['de', 'fr'] })
    const german = join(f.cwd, 'out/de.json')
    const lockFile = join(f.cwd, '.lexaflow-lock.json')
    const edited = '{"hello":"Concurrent edit"}'
    const result = await runGroupedPipeline({ ...f.context, transactionBarrier: async (point, journal) => {
      if (point !== 'staged' || journal.locale !== 'de') return
      if (cause === 'typed output conflict') await writeFile(german, edited)
      else if (cause === 'filesystem error') throw Object.assign(new Error('Permission denied'), { path: german })
      else throw new Error('Publication refused')
    } })
    const code = cause === 'typed output conflict' ? 'OUTPUT_CHANGED' : 'WRITE_FAILED'
    const message = cause === 'typed output conflict' ? 'OUTPUT_CHANGED'
      : cause === 'filesystem error' ? 'Locale de not written: Permission denied' : 'Locale de not written: Publication refused'
    expect(result).toMatchObject({ translated: 1, failed: 1, pending: 1, toTranslate: 1, sourceFilesWritten: 1,
      errors: [{ key: 'hello', locale: 'de', error: code }] })
    expect(result.diagnostics).toContainEqual({ code, file: cause === 'generic error' ? lockFile : german,
      locale: 'de', severity: 'error', message })
    expect(await f.read('out/fr.json')).toEqual({ hello: 'DE Hello' })
    expect(await f.read('out/en.json')).toEqual({ hello: 'Hello' })
    if (cause === 'typed output conflict') expect(await readFile(german, 'utf8')).toBe(edited)
    else await expect(readFile(german)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(Object.keys((await f.lock()).groups['["",["hello"]]']?.targets ?? {})).toEqual(['fr'])
  })

  it('handwritten acceptance preserves exact output bytes and invalid present values without state', async () => {
    const f = await fixture({ good: 'Hello', bad: 'Hello {{name}}', absent: 'Missing' }, { handWrittenLocales: ['de'] })
    await runGroupedPipeline(f.context, { keys: 'absent' })
    await writeFile(join(f.cwd, 'out/de.json'), '{"good":"Meine Worte","bad":"Broken","absent":"DE Missing"}\n')
    f.calls.splice(0)
    const before = await readFile(join(f.cwd, 'out/de.json'))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 0, invalid: 1, pending: 1 })
    expect(f.calls).toEqual([])
    expect(await readFile(join(f.cwd, 'out/de.json'))).toEqual(before)
    const lock = await f.lock()
    expect(lock.groups['["",["good"]]']?.targets.de?.origin).toBe('human')
    expect(lock.groups['["",["bad"]]']).toBeUndefined()
  })

  it('propagates handwritten skipReview to translation and genuinely offline estimates', async () => {
    const f = await fixture({ hello: 'Hello' }, { handWrittenLocales: ['de'] })
    const estimateOffline = vi.fn(async () => ({ model: 'offline', requests: 1, inputTokens: 4, outputTokens: 2, costUsd: null, paidEquivalentUsd: null }))
    await runGroupedPipeline({ ...f.context, estimateOffline }, { dry: true })
    expect(estimateOffline.mock.calls).toHaveLength(1)
    expect(estimateOffline).toHaveBeenCalledWith(expect.objectContaining({ skipReview: true }), expect.objectContaining({ handWrittenLocales: ['de'] }))
    expect(f.createAdapter).not.toHaveBeenCalled()
    await runGroupedPipeline(f.context)
    expect(f.calls[0]?.skipReview).toBe(true)
  })

  it('withholds incomplete new arrays and appends while unrelated siblings progress', async () => {
    const f = await fixture({ rows: ['First', 'Second'], hello: 'Hello' })
    f.respond(request => ({ translations: request.texts.filter(text => text.key !== 'rows.1').map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 1, pending: 2, failed: 2 })
    expect(await f.read()).toEqual({ hello: 'DE Hello' })
    f.respond(request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 2, pending: 0 })
    await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ rows: ['First', 'Second', 'Third', 'Fourth'], hello: 'Hello changed' }))
    f.respond(request => ({ translations: request.texts.filter(text => text.key !== 'rows.3').map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 1, pending: 2 })
    expect((await f.read()).rows).toEqual(['DE First', 'DE Second'])
  })

  it('preserves external output edits made during provider work', async () => {
    const f = await fixture({ hello: 'Hello' })
    await runGroupedPipeline(f.context)
    const oldLock = await readFile(join(f.cwd, '.lexaflow-lock.json'))
    f.respond(async request => {
      await writeFile(join(f.cwd, 'out/de.json'), '{"hello":"External edit"}')
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Hallo' })) }
    })
    expect(await runGroupedPipeline(f.context, { force: true })).toMatchObject({ translated: 0, failed: 1 })
    expect(await f.read()).toEqual({ hello: 'External edit' })
    expect(await readFile(join(f.cwd, '.lexaflow-lock.json'))).toEqual(oldLock)
  })

  it('preserves concurrent project lock changes and reports the lock conflict accurately', async () => {
    const f = await fixture({ hello: 'Hello' })
    const external = '{"version":8,"revision":7,"groups":{}}'
    f.respond(async request => {
      await writeFile(join(f.cwd, '.lexaflow-lock.json'), external)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Hallo' })) }
    })
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: 0, failed: 1, sourceFilesWritten: 0, errors: [{ error: 'LOCK_CHANGED' }] })
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'LOCK_CHANGED' })]))
    expect(await readFile(join(f.cwd, '.lexaflow-lock.json'), 'utf8')).toBe(external)
  })

  it('withholds stale source work and never overwrites source-artifact edits', async () => {
    const f = await fixture({ hello: 'Hello' })
    f.respond(async request => {
      await writeFile(join(f.cwd, 'source.json'), '{"hello":"New source"}')
      await writeFile(join(f.cwd, 'out/en.json'), '{"hello":"External source artifact"}')
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Hallo' })) }
    })
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 0, failed: 1, pending: 1, sourceFilesWritten: 0 })
    expect(await f.read('out/en.json')).toEqual({ hello: 'External source artifact' })
    await expect(readFile(join(f.cwd, 'out/de.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['source', 'config'] as const)('filters stale work after a concurrent %s edit', async changed => {
    const f = await fixture({ hello: 'Hello' }, { sourceFiles: ['source.json', 'other.json'] })
    const source = join(f.cwd, 'source.json')
    const config = join(f.cwd, 'settings.json')
    await writeFile(config, '{}')
    await writeFile(join(f.cwd, 'other.json'), '{"goodbye":"Goodbye"}')
    const context = { ...f.context, configFiles: [config],
      sources: [...f.context.sources, { file: 'other.json', namespace: '' }] }
    const changedFile = changed === 'source' ? source : config
    const changedValue = changed === 'source' ? '{"hello":"Changed"}' : '{"changed":true}'
    f.respond(async request => {
      await writeFile(changedFile, changedValue)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }
    })
    const result = await runGroupedPipeline(context)
    expect(result).toMatchObject({ translated: changed === 'source' ? 1 : 0, failed: changed === 'source' ? 1 : 2, sourceFilesWritten: 0 })
    expect(result.diagnostics).toContainEqual({ code: 'SOURCE_CHANGED', file: changedFile, severity: 'error',
      message: 'Planning input changed during translation' })
    for (const error of result.errors) expect(error).toMatchObject({ locale: 'de', error: 'SOURCE_CHANGED' })
    expect(result.errors.map(error => error.key).toSorted()).toEqual(changed === 'source' ? ['hello'] : ['goodbye', 'hello'])
    expect(await readFile(changedFile, 'utf8')).toBe(changedValue)
    await expect(readFile(join(f.cwd, 'out/en.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    if (changed === 'source') expect(await f.read()).toEqual({ goodbye: 'DE Goodbye' })
    else await expect(readFile(join(f.cwd, 'out/de.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('holds the same lock lease throughout provider work and releases all guards', async () => {
    const f = await fixture({ hello: 'Hello' })
    f.respond(async request => {
      expect((await readdir(f.cwd)).some(file => file.endsWith('.lexaflow-write'))).toBe(true)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Hallo' })) }
    })
    await runGroupedPipeline(f.context)
    expect((await readdir(f.cwd)).some(file => file.includes('.lexaflow-write') || file.includes('transaction'))).toBe(false)
  })

  it('rejects destructive source/output/lock/config aliases before provider construction', async () => {
    const f = await fixture({ hello: 'Hello' }, { outputDir: '.', output: { path: '{outputDir}/{locale}.json' } })
    await symlink(join(f.cwd, 'source.json'), join(f.cwd, 'de.json'))
    await expect(runGroupedPipeline(f.context)).rejects.toThrow(/aliases/)
    expect(f.createAdapter).not.toHaveBeenCalled()
    await rm(join(f.cwd, 'de.json'))
    await writeFile(join(f.cwd, 'settings.json'), '{}')
    await symlink(join(f.cwd, 'settings.json'), join(f.cwd, 'de.json'))
    await expect(runGroupedPipeline({ ...f.context, configFiles: ['settings.json'] })).rejects.toThrow(/roles collide/)
    expect(f.createAdapter).not.toHaveBeenCalled()
    await expect(runGroupedPipeline({ ...f.context, configFiles: ['.lexaflow-lock.json'] })).rejects.toThrow(/roles collide/)
  })

  it('rejects source artifacts aliasing a target output before provider construction', async () => {
    const f = await fixture({ hello: 'Hello' })
    await mkdir(join(f.cwd, 'out'))
    await writeFile(join(f.cwd, 'out/de.json'), '{}')
    await symlink('de.json', join(f.cwd, 'out/en.json'))
    await expect(runGroupedPipeline(f.context)).rejects.toThrow(/Source artifact aliases another destination/)
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await f.read()).toEqual({})
  })

  it.each([{ one: { $one: '' } }, { pipe: ' | Other' }])('refuses empty plural source branches before provider construction: %j', async source => {
    const f = await fixture(source)
    await expect(runGroupedPipeline(f.context)).rejects.toThrow(/Invalid source artifact/)
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('reports typed source HTML policy failures before provider construction or artifacts', async () => {
    const f = await fixture({ html: { $value: '<b>Hello {{name}}</b>', $raw: true } }, { outputFormat: 'nuxt-i18n' })
    const operation = runGroupedPipeline(f.context)
    await expect(operation).rejects.toBeInstanceOf(GroupEngineError)
    await expect(operation).rejects.toMatchObject({ code: 'SOURCE_INVALID', exitCode: 1, key: 'html', locale: 'en', file: join(f.cwd, 'source.json') })
    await expect(operation).rejects.toThrow('HTML_MESSAGE_REJECTED')
    expect(f.createAdapter).not.toHaveBeenCalled()
    for (const file of ['out/en.json', 'out/de.json', '.lexaflow-lock.json']) await expect(readFile(join(f.cwd, file))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('custom adapters cannot bypass final placeholder, encoding or script rejection', async () => {
    const f = await fixture({ broken: 'Hello {{name}} {{place}}', encoding: 'Hello', script: 'Hello', valid: 'World' },
      { validation: { htmlMessages: 'allow' } })
    f.respond(request => ({ translations: request.texts.map(text => ({ id: text.id,
      translatedValue: text.key === 'broken' ? '<b>Hallo</b>' : text.key === 'encoding' ? 'Das ist fÃ¼r die Ãœbersicht und GrÃ¶ÃŸe' : text.key === 'script' ? '漢字の文章' : 'Welt' })) }))
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: 1, failed: 3, pending: 3 })
    expect(result.errors.find(error => error.key === 'broken')).toEqual({ key: 'broken', locale: 'de',
      error: 'Refused by the write gate: Placeholder name requires multiplicity 1, received 0; Placeholder place requires multiplicity 1, received 0' })
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'HTML_MESSAGE_ALLOWED', key: 'broken', severity: 'warning' }))
    expect(await f.read()).toEqual({ valid: 'Welt' })
  })

  it('preserves untouched locale bytes and unknown leaves under scoped generation/pruning', async () => {
    const f = await fixture({ keep: 'Keep', removed: 'Removed' }, { targetLocales: ['de', 'fr'] })
    await runGroupedPipeline(f.context)
    const french = await readFile(join(f.cwd, 'out/fr.json'))
    await writeFile(join(f.cwd, 'out/de.json'), '{"keep":"DE Keep","removed":"DE Removed","unknown":"Keep me"}')
    await writeFile(join(f.cwd, 'source.json'), '{"keep":"Keep changed"}')
    expect(await runGroupedPipeline(f.context, { locales: ['de'], keys: 'keep' })).toMatchObject({ translated: 1 })
    expect(await f.read()).toEqual({ keep: 'DE Keep changed', removed: 'DE Removed', unknown: 'Keep me' })
    await runGroupedPipeline(f.context, { locales: ['de'], prune: true, keys: 'removed' })
    expect(await f.read()).toEqual({ keep: 'DE Keep changed', unknown: 'Keep me' })
    expect(await readFile(join(f.cwd, 'out/fr.json'))).toEqual(french)
  })

  it('withholds tail pruning when a retained array descendant fails generation', async () => {
    const f = await fixture({ rows: ['First', 'Second', 'Third'], other: 'Other' })
    await runGroupedPipeline(f.context)
    await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ rows: ['Changed', 'Second'], other: 'New other' }))
    f.respond(request => ({ translations: request.texts.filter(text => text.key !== 'rows.0').map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }))
    expect(await runGroupedPipeline(f.context, { prune: true })).toMatchObject({ translated: 1, failed: 1 })
    expect((await f.read()).rows).toEqual(['DE First', 'DE Second', 'DE Third'])
    expect((await f.lock()).groups['["",["rows",2]]']).toBeDefined()
    f.respond(request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })) }))
    await runGroupedPipeline(f.context, { prune: true })
    expect((await f.read()).rows).toEqual(['DE Changed', 'DE Second'])
    expect((await f.lock()).groups['["",["rows",2]]']).toBeUndefined()
  })

  it.each(['source', 'output'] as const)('changed %s file withholds its groups while same-locale unrelated files progress', async kind => {
    const f = await fixture({ first: 'First' }, { output: { namespaceMode: 'separate' } })
    await writeFile(join(f.cwd, 'second.json'), '{"second":"Second"}')
    const context = { ...f.context, sources: [{ file: 'source.json', namespace: 'first' }, { file: 'second.json', namespace: 'second' }] }
    await runGroupedPipeline(context)
    f.respond(async request => {
      await writeFile(join(f.cwd, kind === 'source' ? 'source.json' : 'out/de/first.json'), kind === 'source' ? '{"first":"External source"}' : '{"first":"External target"}')
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `NEW ${text.value}` })) }
    })
    expect(await runGroupedPipeline(context, { force: true })).toMatchObject({ translated: 1, failed: 1 })
    expect(await f.read('out/de/second.json')).toEqual({ second: 'NEW Second' })
    expect(await f.read('out/de/first.json')).toEqual({ first: kind === 'source' ? 'DE First' : 'External target' })
  })

  it('withholds a changed empty source namespace while unrelated artifacts and translations commit', async () => {
    const f = await fixture({ sections: {} }, { output: { namespaceMode: 'separate' } })
    const editedSource = join(f.cwd, 'source.json')
    const textSource = join(f.cwd, 'text.json')
    const emptyArtifact = join(f.cwd, 'out/en/empty.json')
    await writeFile(join(f.cwd, 'extras.json'), '{"extras":[]}')
    await writeFile(textSource, '{"title":"Title"}')
    const context = { ...f.context, sources: [
      { file: 'source.json', namespace: 'empty' }, { file: 'extras.json', namespace: 'empty' }, { file: 'text.json', namespace: 'text' },
    ] }
    await runGroupedPipeline(context)
    const previous = await readFile(emptyArtifact)
    await writeFile(editedSource, '{"planned":{}}')
    await writeFile(textSource, '{"title":"New title"}')
    f.respond(async request => {
      await writeFile(editedSource, '{"concurrent":{}}')
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Neuer Titel' })) }
    })

    const result = await runGroupedPipeline(context)
    expect(result).toMatchObject({ translated: 1, failed: 0, pending: 0, sourceFilesWritten: 1 })
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'SOURCE_CHANGED', file: editedSource }))
    expect(await readFile(emptyArtifact)).toEqual(previous)
    expect(await f.read('out/en/text.json')).toEqual({ title: 'New title' })
    expect(await f.read('out/de/text.json')).toEqual({ title: 'Neuer Titel' })
  })

  it('canonical aliases coalesce distinct leaves into one output and retain both on rerun', async () => {
    const f = await fixture({ first: 'First' }, { output: { namespaceMode: 'separate' } })
    await writeFile(join(f.cwd, 'second.json'), '{"second":"Second"}')
    await mkdir(join(f.cwd, 'out/de'), { recursive: true })
    await writeFile(join(f.cwd, 'out/de/first.json'), '{}')
    await symlink('first.json', join(f.cwd, 'out/de/second.json'))
    const context = { ...f.context, sources: [{ file: 'source.json', namespace: 'first' }, { file: 'second.json', namespace: 'second' }] }
    expect(await runGroupedPipeline(context)).toMatchObject({ translated: 2, pending: 0 })
    expect(await f.read('out/de/first.json')).toEqual({ first: 'DE First', second: 'DE Second' })
    f.createAdapter.mockClear()
    expect(await runGroupedPipeline(context)).toMatchObject({ translated: 0, pending: 0 })
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('permits only exact byte no-op source artifacts aliasing the authored input', async () => {
    const f = await fixture({ hello: 'Hello' }, { outputDir: '.' })
    await writeFile(join(f.cwd, 'source.json'), '{\n  "hello": "Hello"\n}\n')
    await symlink('source.json', join(f.cwd, 'en.json'))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 1, sourceFilesWritten: 0 })
    await writeFile(join(f.cwd, 'source.json'), '{"hello":"Hello {{name}}"}')
    f.createAdapter.mockClear()
    await expect(runGroupedPipeline(f.context)).rejects.toThrow(/rewrite authoring input/)
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await readFile(join(f.cwd, 'source.json'), 'utf8')).toBe('{"hello":"Hello {{name}}"}')
  })

  it('recovers a stable prepared journal before mutating planning; previews never repair', async () => {
    const f = await fixture({ hello: 'Hello' })
    await runGroupedPipeline(f.context)
    const output = join(f.cwd, 'out/de.json')
    const lock = join(f.cwd, '.lexaflow-lock.json')
    const fingerprint = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
    const beforeState = (await f.lock()).groups['["",["hello"]]']?.targets.de
    if (!beforeState) throw new Error('Expected prior state')
    await expect(commitGroupTransaction({ locale: 'de', sources: [], outputs: [{ kind: 'authoring', snapshot: { file: output, hash: fingerprint(await readFile(output)) }, bytes: '{"hello":"Interrupted"}' }],
      project: { snapshot: { file: lock, hash: fingerprint(await readFile(lock)) }, expectedRevision: (await f.lock()).revision,
        patches: [{ id: '["",["hello"]]', target: { ...beforeState, valueHash: fingerprint(Buffer.from('Interrupted')) } }] },
      barrier: point => { if (point === 'prepared') throw new Error('Simulated crash') } })).rejects.toThrow('Simulated crash')
    const before = await readdir(f.cwd)
    await expect(runGroupedPipeline(f.context, { check: true })).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
    expect(await readdir(f.cwd)).toEqual(before)
    f.createAdapter.mockClear()
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 0, pending: 0 })
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await f.read()).toEqual({ hello: 'Interrupted' })
    expect((await readdir(f.cwd)).some(file => file.includes('transaction'))).toBe(false)
  })

  it('emits provider-free empty source containers and enforces grouped HTML policy', async () => {
    const f = await fixture({ list: [], nested: {} }, { outputFormat: 'nuxt-i18n', validation: { htmlMessages: 'allow' } })
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 0, sourceFilesWritten: 1 })
    expect(f.createAdapter).not.toHaveBeenCalled()
    expect(await f.read('out/en.json')).toEqual({ list: [], nested: {} })
    await writeFile(join(f.cwd, 'source.json'), '{"html":"<strong>Hello</strong>"}')
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 1, failed: 0 })
    expect((await f.read()).html).toBe('DE <strong>Hello</strong>')
  })

  it('preserves category wire/forms assembly and equal count-form collapse through the real AI adapter', async () => {
    const f = await fixture({ count: '{{count}} vehicle', hello: 'Hello' }, { adapter: 'ai', ai: { provider: 'google', review: false }, output: { pipePlurals: 'cldr' } })
    const PayloadSchema = z.object({ items: z.array(z.object({ id: z.string(), text: z.string(), pipeCategories: z.string().optional() })) })
    const payloads: z.infer<typeof PayloadSchema>[] = []
    const model = new MockLanguageModelV4({ provider: 'mock', modelId: 'mock', doGenerate: async options => {
      const text = options.prompt.filter(item => item.role === 'user').flatMap(item => item.content).flatMap(item => item.type === 'text' ? [item.text] : []).join('')
      const payload = PayloadSchema.parse(JSON.parse(text))
      payloads.push(payload)
      return { content: [{ type: 'text', text: JSON.stringify({ items: outputItems(payload.items, item => item.pipeCategories
        ? item.pipeCategories.split(' | ').map(() => `DE ${item.text}`).join(' | ') : `DE ${item.text}`) }) }],
        finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }, warnings: [] }
    } })
    const createAdapter = () => {
      const adapter = new AiAdapter(AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false }), translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }),
        { model, interpolation: { prefix: '{{', suffix: '}}' }, pipePlurals: true, pipePluralCategories: true, protectVueI18nSyntax: true })
      adapter.checkStatus = async () => ({ available: true })
      return adapter
    }
    expect(await runGroupedPipeline({ ...f.context, createAdapter })).toMatchObject({ translated: 2, pending: 0 })
    expect(payloads.flatMap(payload => payload.items).find(item => item.pipeCategories)?.pipeCategories).toBe('one | other')
    expect((await f.read()).count).toBe('DE {count} vehicle')
    expect(await runGroupedPipeline({ ...f.context, createAdapter }, { check: true })).toMatchObject({ pending: 0, countPending: 0 })
  })

  it('uses shared note matching in offline estimates; no-match payload bytes and note-only freshness stay stable', async () => {
    const f = await fixture({ job: 'Service visit' }, { adapter: 'ai', ai: { provider: 'google', review: true, termNotes: { Service: 'A workshop service' } } })
    const measured: string[] = []
    const estimateOffline: NonNullable<GroupedPipelineContext['estimateOffline']> = async (request, config) => estimateAiRequest(request, {
      config: AiConfigSchema.parse(config.ai), model: 'mock', countTokens: text => { measured.push(text); return text.length }, priceLookup: () => null,
    })
    await runGroupedPipeline({ ...f.context, estimateOffline }, { dry: true })
    expect(measured.some(text => text.includes('A workshop service'))).toBe(true)
    measured.splice(0)
    const unmatched = { ...f.config, ai: { provider: 'google', review: true, termNotes: { Unrelated: 'Never sent' } } }
    await runGroupedPipeline({ ...f.context, config: unmatched, estimateOffline }, { dry: true })
    const noMatch = [...measured]
    measured.splice(0)
    await runGroupedPipeline({ ...f.context, config: { ...f.config, ai: { provider: 'google', review: true } }, estimateOffline }, { dry: true })
    expect(measured).toEqual(noMatch)
    await runGroupedPipeline(f.context)
    f.createAdapter.mockClear()
    expect(await runGroupedPipeline({ ...f.context, config: unmatched })).toMatchObject({ translated: 0, pending: 0 })
    expect(f.createAdapter).not.toHaveBeenCalled()
  })

  it('rejects a late catalog edit while accepting several hand-written values', async () => {
    const f = await fixture({ title: 'Title', message: 'Message' }, { handWrittenLocales: ['de'] })
    await runGroupedPipeline(f.context)
    const previous = await f.lock()
    const file = join(f.cwd, 'out/de.json')
    const edits = { title: 'Überschrift', message: 'Nachricht' }
    await writeFile(file, JSON.stringify(edits))
    const later = { ...edits, message: 'Neuere Nachricht' }
    const result = await runGroupedPipeline({ ...f.context, transactionBarrier: async (point, journal) => {
      if (journal.locale === 'de' && point === 'staged') await writeFile(file, JSON.stringify(later))
    } })
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'SOURCE_CHANGED', file }))
    expect(await f.lock()).toEqual(previous)
    expect(await f.read()).toEqual(later)
  })

  it('stops after a published transaction failure, reports committed counts, and recovers on rerun', async () => {
    const f = await fixture({ hello: 'Hello' }, { targetLocales: ['de', 'fr'] })
    const result = await runGroupedPipeline({ ...f.context, transactionBarrier: (point, journal) => {
      if (point === 'prepared' && journal.locale === 'fr') throw new Error('Injected write failure')
    } })
    expect(result).toMatchObject({ translated: 1, pending: 1, failed: 1, sourceFilesWritten: 0, toTranslate: 1 })
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'RECOVERY_REQUIRED' })]))
    expect(await f.read()).toEqual({ hello: 'DE Hello' })
    await expect(runGroupedPipeline(f.context, { check: true })).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 0, pending: 0, sourceFilesWritten: 1 })
    expect(await f.read('out/fr.json')).toEqual({ hello: 'DE Hello' })
  })

  it.each(['target', 'source'] as const)('accounts durable %s writes when the committed barrier throws', async kind => {
    const f = await fixture({ hello: 'Hello' }, { targetLocales: ['de', 'fr'] })
    const result = await runGroupedPipeline({ ...f.context, transactionBarrier: (point, journal) => {
      if (point === 'committed' && journal.locale === (kind === 'target' ? 'de' : null)) throw new Error('Committed boundary failure')
    } })
    expect(result).toMatchObject({ translated: kind === 'target' ? 1 : 2, pending: kind === 'target' ? 1 : 0,
      failed: 0, toTranslate: kind === 'target' ? 1 : 0, sourceFilesWritten: kind === 'target' ? 0 : 1 })
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'RECOVERY_REQUIRED' })]))
    expect(result.errors).toEqual([])
    expect(await f.read()).toEqual({ hello: 'DE Hello' })
    if (kind === 'target') await expect(readFile(join(f.cwd, 'out/fr.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    else expect(await f.read('out/en.json')).toEqual({ hello: 'Hello' })
    expect((await f.lock()).groups['["",["hello"]]']?.targets.de).toBeDefined()
    await expect(runGroupedPipeline(f.context, { check: true })).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: kind === 'target' ? 1 : 0, pending: 0, failed: 0, toTranslate: 0 })
  })

  it.each(['source-change', 'plain-error', 'published'] as const)('preserves translated work when a source artifact fails at %s', async failure => {
    const f = await fixture({ hello: 'Hello' })
    const source = join(f.cwd, 'source.json')
    const artifact = join(f.cwd, 'out/en.json')
    const lockFile = join(f.cwd, '.lexaflow-lock.json')
    const result = await runGroupedPipeline({ ...f.context, transactionBarrier: async (point, journal) => {
      if (journal.locale !== null) return
      if (point === 'staged' && failure === 'source-change') await writeFile(source, '{"hello":"New source"}')
      if (point === 'staged' && failure === 'plain-error') throw new Error('Injected source artifact failure')
      if (point === 'prepared' && failure === 'published') throw new Error('Interrupted source artifact transaction')
    } })
    expect(result).toMatchObject({ translated: 1, failed: 0, pending: 0, sourceFilesWritten: 0, errors: [] })
    expect(result.diagnostics).toContainEqual(expect.objectContaining(failure === 'source-change'
      ? { code: 'SOURCE_CHANGED', file: source, severity: 'error' }
      : failure === 'plain-error'
        ? { code: 'WRITE_FAILED', file: artifact, severity: 'error', message: 'Source artifact not written: Injected source artifact failure' }
        : { code: 'RECOVERY_REQUIRED', file: lockFile, severity: 'error', message: 'Source artifact transaction requires recovery' }))
    expect(await f.read()).toEqual({ hello: 'DE Hello' })
    await expect(readFile(artifact)).rejects.toMatchObject({ code: 'ENOENT' })
    if (failure === 'published') await expect(runGroupedPipeline(f.context, { check: true })).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
    const retry = await runGroupedPipeline(f.context)
    expect(retry).toMatchObject({ translated: failure === 'source-change' ? 1 : 0, pending: 0, failed: 0 })
    expect(await f.read('out/en.json')).toEqual({ hello: failure === 'source-change' ? 'New source' : 'Hello' })
  })

  it.each(['target', 'source'] as const)('accounts durable %s writes when transaction cleanup fails', async kind => {
    const f = await fixture({ hello: 'Hello' }, { targetLocales: ['de', 'fr'] })
    let failCleanup = false
    let injected = false
    const originalRm = fs.rm
    vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (failCleanup && !injected && typeof file === 'string' && file.endsWith('.stage')) {
        injected = true
        throw new Error('Cleanup failure')
      }
      return originalRm(file, options)
    })
    const result = await runGroupedPipeline({ ...f.context, transactionBarrier: (point, journal) => {
      if (point === 'committed' && journal.locale === (kind === 'target' ? 'de' : null)) failCleanup = true
    } })
    expect(injected).toBe(true)
    expect(result).toMatchObject({ translated: kind === 'target' ? 1 : 2, pending: kind === 'target' ? 1 : 0,
      failed: 0, toTranslate: kind === 'target' ? 1 : 0, sourceFilesWritten: kind === 'target' ? 0 : 1 })
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'RECOVERY_REQUIRED' })]))
    expect(result.errors).toEqual([])
    expect(await f.read()).toEqual({ hello: 'DE Hello' })
    if (kind === 'source') expect(await f.read('out/en.json')).toEqual({ hello: 'Hello' })
    await expect(runGroupedPipeline(f.context, { dry: true })).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' })
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: kind === 'target' ? 1 : 0, pending: 0, failed: 0, toTranslate: 0 })
  })

  it('returns safe partial errors when a custom adapter throws secret-bearing details', async () => {
    const f = await fixture({ hello: 'Hello' })
    f.respond(() => { throw new Error('SDK failure: SECRET_SENTINEL_private_token') })
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: 0, pending: 1, failed: 1 })
    expect(JSON.stringify(result)).not.toContain('SECRET_SENTINEL')
    expect(result.errors[0]?.error).toBe('Adapter request failed or returned an invalid response')
  })

  it.each(['missing factory', 'unavailable adapter'] as const)('stops before dispatch on %s', async reason => {
    const f = await fixture({ hello: 'Hello' })
    const context = reason === 'missing factory' ? { ...f.context, createAdapter: undefined } : f.context
    vi.mocked(f.adapter.checkStatus).mockResolvedValue({ available: false })
    await expect(runGroupedPipeline(context)).rejects.toThrow(reason === 'missing factory'
      ? 'Eligible translation work requires an adapter factory' : 'Translation adapter unavailable')
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect(f.adapter.checkStatus).toHaveBeenCalledTimes(reason === 'missing factory' ? 0 : 1)
    expect((await readdir(f.cwd)).toSorted()).toEqual(['out', 'source.json'])
    expect(await readdir(join(f.cwd, 'out'))).toEqual([])
    vi.mocked(f.adapter.checkStatus).mockResolvedValue({ available: true })
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 1, pending: 0, failed: 0 })
  })

  it.each([
    ['HTTP 400', 'Translation adapter unavailable (HTTP 400)'],
    ['HTTP 400\nSECRET_SENTINEL_private_token', 'Translation adapter unavailable'],
  ])('reports only a safe provider preflight status', async (error, message) => {
    const f = await fixture({ hello: 'Hello' })
    vi.mocked(f.adapter.checkStatus).mockResolvedValue({ available: false, error })
    await expect(runGroupedPipeline(f.context)).rejects.toMatchObject({ message })
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
  })

  it('retains available usage even when the response item boundary is invalid', async () => {
    const f = await fixture({ hello: 'Hello' })
    f.respond(() => ({ translations: [{ id: 'unknown', translatedValue: 'Hallo' }], usage: {
      requests: 1, inputTokens: 8, outputTokens: 3, model: 'fake', costUsd: 0, paidEquivalentUsd: null,
    } }))
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: 0, failed: 1, usage: { total: { requests: 1, inputTokens: 8, outputTokens: 3 } } })
  })

  it.each(['reported', 'failed-unpriced', 'failed-free', 'success-unpriced'] as const)('preserves provider cost evidence when needed (%s)', async scenario => {
    const f = await fixture({ hello: 'Hello' })
    const pendingReceipt = join(f.cwd, '.lexaflow-lock.json.lexaflow-provider-pending')
    const failed = scenario === 'failed-unpriced' || scenario === 'failed-free'
    const uncertain = scenario === 'reported' || scenario === 'failed-unpriced'
    f.respond(request => ({
      translations: failed ? [] : request.texts.map(text => ({ id: text.id, translatedValue: 'Hallo' })),
      ...(failed ? { errors: request.texts.map(text => ({ id: text.id, error: 'Upstream refusal' })) } : {}),
      ...(scenario === 'reported' ? { unknownProviderCost: true } : {}),
      usage: { requests: 1, inputTokens: null, outputTokens: null, model: 'fake',
        costUsd: scenario === 'failed-free' ? 0 : null, paidEquivalentUsd: null },
    }))
    const first = await runGroupedPipeline(f.context)
    expect(first).toMatchObject({ translated: failed ? 0 : 1, failed: failed ? 1 : 0 })
    const costWarning = first.diagnostics.find(issue => issue.code === 'PROVIDER_COST_UNKNOWN')
    if (uncertain) {
      expect(costWarning).toMatchObject({ severity: 'warning', message: expect.stringContaining('recover --acknowledge-provider-cost') })
      expect(await readFile(pendingReceipt, 'utf8')).toBe('')
    } else {
      expect(costWarning).toBeUndefined()
      await expect(readFile(pendingReceipt)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    await writeFile(join(f.cwd, 'source.json'), '{"hello":"Changed"}')
    const second = await runGroupedPipeline(f.context)
    expect(f.calls).toHaveLength(uncertain ? 1 : 2)
    expect(second.diagnostics.some(issue => issue.code === 'PROVIDER_COST_UNKNOWN' && issue.severity === 'error')).toBe(uncertain)
  })

  it.each(['duplicate', 'unknown'] as const)('withholds ambiguous provider answers (%s)', async invalid => {
    const f = await fixture({ hello: 'Hello', other: 'Other' })
    f.respond(request => {
      const hello = request.texts.find(text => text.key === 'hello')
      if (!hello) throw new Error('Missing hello request')
      return {
        translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })),
        unresolvedMeaning: [{ id: invalid === 'duplicate' ? hello.id : 'unrequested', reason: 'permission' }],
      }
    })
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: invalid === 'duplicate' ? 1 : 0, pending: invalid === 'duplicate' ? 1 : 2,
      failed: invalid === 'duplicate' ? 1 : 2, toTranslate: invalid === 'duplicate' ? 1 : 2 })
    expect(result.diagnostics.some(diagnostic => diagnostic.code === 'MEANING_UNRESOLVED')).toBe(false)
    expect(result.errors).toEqual((invalid === 'duplicate' ? ['hello'] : ['hello', 'other'])
      .map(key => ({ key, locale: 'de', error: 'Invalid, duplicate or missing response member ID' })))
    if (invalid === 'duplicate') expect(await f.read()).toEqual({ other: 'DE Other' })
    else await expect(readFile(join(f.cwd, 'out/de.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('maps/deduplicates committed echo member IDs to runtime group IDs and preserves adapter metadata', async () => {
    const f = await fixture({ count: { $one: 'One', $other: 'Many' }, failed: { $one: 'First', $other: 'Others' }, hello: 'Hello' })
    f.respond(request => ({
      translations: request.texts.filter(text => text.key !== 'failed' || text.pluralForm !== 'other').map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })),
      acceptedEchoes: request.texts.length + 1,
      acceptedEchoIds: [...request.texts.map(text => text.id), ...request.texts.filter(text => text.key === 'hello').map(text => text.id), 'unknown'],
      reviewFlagged: { flagged: 3, total: 5 }, batchSizeChanges: [{ afterBatch: 1, from: 20, to: 10 }],
      usage: { requests: 2, inputTokens: 12, outputTokens: 7, model: 'fake', costUsd: 0, paidEquivalentUsd: null },
    }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({
      translated: 2, failed: 1, pending: 1,
      acceptedEchoes: { de: 2 }, acceptedEchoIds: { de: ['["",["count"]]', '["",["hello"]]'] },
      reviewFlagged: { de: { flagged: 3, total: 5 } }, batchSizeChanges: { de: [{ afterBatch: 1, from: 20, to: 10 }] },
      usage: { perLocale: { de: { requests: 2 } }, total: { inputTokens: 12, outputTokens: 7 } },
    })
  })

  it('reports form and encoding repair counts for each locale that supplied them', async () => {
    const f = await fixture({ hello: 'Hello' }, { targetLocales: ['de', 'fr', 'it'] })
    f.respond(request => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale} Hello` })),
      ...(request.targetLocale === 'de' ? { collapsedForms: 1, droppedForms: 2, repairedEncoding: 3 } : {}),
      ...(request.targetLocale === 'it' ? { collapsedForms: 4, droppedForms: 5, repairedEncoding: 6 } : {}),
    }))
    const result = await runGroupedPipeline(f.context)
    expect(result.translated).toBe(3)
    expect(result.collapsedForms).toEqual({ de: 1, it: 4 })
    expect(result.droppedForms).toEqual({ de: 2, it: 5 })
    expect(result.repairedEncoding).toEqual({ de: 3, it: 6 })
  })

  it.each(['complete', 'partial'] as const)('records only checks shared by every plural member (%s)', async report => {
    const f = await fixture({
      count: { $one: 'One file', $other: 'More files' },
      raw: { $raw: true, $value: 'Brand' },
    }, { targetLocales: ['de', 'fr'], handWrittenLocales: ['fr'], ai: { provider: 'google', review: 'flagged' } })
    f.respond(request => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: `Translated ${text.value}` })),
      reviewAccepted: request.texts.filter(text => text.pluralForm === 'one' || report === 'complete')
        .map(text => ({ id: text.id, checks: text.pluralForm === 'one' ? ['glossary', 'leftover'] : ['glossary'] })),
    }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 4, failed: 0, pending: 0 })
    expect(f.calls.map(call => [call.targetLocale, call.skipReview])).toEqual([['de', false], ['fr', true]])
    const targets = (await f.lock()).groups['["",["count"]]']?.targets
    expect(targets?.de?.reviewed?.checks).toEqual(report === 'complete' ? ['glossary'] : undefined)
    expect(targets?.fr?.reviewed).toBeUndefined()
    expect((await f.lock()).groups['["",["raw"]]']?.targets.de?.reviewed).toBeUndefined()
  })

  it('preserves count-only echo metadata for fully committed standalone requests', async () => {
    const f = await fixture({ hello: 'Hello', raw: { $raw: true, $value: 'Brand' } }, { targetLocales: ['de', 'fr'] })
    f.respond(request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale} Hello` })), acceptedEchoes: 10 }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 4, acceptedEchoes: { de: 1, fr: 1 } })
  })

  it('omits uncertain count-only echo telemetry when member rows compose plural groups', async () => {
    const f = await fixture({ count: { $one: 'One', $other: 'Many' } })
    f.respond(request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })), acceptedEchoes: 2 }))
    const result = await runGroupedPipeline(f.context)
    expect(result.translated).toBe(1)
    expect(result.acceptedEchoes).toBeUndefined()
    expect(result.acceptedEchoIds).toBeUndefined()
  })

  it('preserves safe stop metadata and final pending counts after committing finished work', async () => {
    const f = await fixture({ hello: 'Hello' }, { targetLocales: ['de', 'fr'] })
    f.respond(request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Hallo' })),
      aborted: { reason: 'budget', message: 'SECRET_SENTINEL_vendor_detail' } }))
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: 1, pending: 1, failed: 0, toTranslate: 1, stopped: { reason: 'budget', message: 'Translation stopped by budget', pending: 1 } })
    expect(JSON.stringify(result)).not.toContain('SECRET_SENTINEL')
    expect(f.calls).toHaveLength(1)
    await expect(readFile(join(f.cwd, 'out/fr.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps a wholly unsent budget-aborted batch pending without failures', async () => {
    const f = await fixture({ hello: 'Hello' }, { targetLocales: ['de', 'fr'] })
    f.respond(() => ({ translations: [], aborted: { reason: 'budget', message: 'No request admitted' } }))
    expect(await runGroupedPipeline(f.context)).toMatchObject({ translated: 0, pending: 2, failed: 0, toTranslate: 2, errors: [] })
    expect(f.calls.map(call => call.targetLocale)).toEqual(['de'])
  })

  it('keeps a group pending when the stop left one of its members unsent', async () => {
    const f = await fixture({ count: { $one: 'One loan', $other: '{count} loans' }, hello: 'Hello' }, { targetLocales: ['de'] })
    f.respond(request => ({ translations: request.texts.filter(text => text.pluralForm !== 'other').map(text => ({ id: text.id, translatedValue: `DE ${text.value}` })),
      aborted: { reason: 'budget', message: 'Stopped' } }))
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: 1, pending: 1, failed: 0, errors: [], stopped: { reason: 'budget', pending: 1 } })
  })

  it('fails a group with an errored member and an unsent member after a stop, reporting the error', async () => {
    const f = await fixture({ count: { $one: 'One loan', $other: '{count} loans' } }, { targetLocales: ['de'] })
    f.respond(request => ({ translations: [], errors: request.texts.filter(text => text.pluralForm === 'one').map(text => ({ id: text.id, error: 'verify: placeholder missing' })),
      aborted: { reason: 'budget', message: 'Stopped' } }))
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: 0, pending: 1, failed: 1, stopped: { reason: 'budget' } })
    expect(result.errors).toHaveLength(1)
  })

  it.each(['failure-mode', 'cancel'] as const)('keeps unscheduled locales pending after %s stops scheduling', async reason => {
    const f = await fixture({ hello: 'Hello' }, { targetLocales: ['de', 'fr'], translation: { failureMode: 'abort' } })
    const controller = new AbortController()
    f.respond(request => {
      if (reason === 'failure-mode') return { translations: [] }
      controller.abort()
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Hallo' })) }
    })
    const result = await runGroupedPipeline(f.context, { signal: controller.signal })
    expect(result).toMatchObject({ translated: reason === 'cancel' ? 1 : 0, pending: reason === 'cancel' ? 1 : 2,
      failed: reason === 'cancel' ? 0 : 1, toTranslate: reason === 'cancel' ? 1 : 2 })
    expect(f.calls.map(call => call.targetLocale)).toEqual(['de'])
    if (reason === 'cancel') expect(result.cancelled).toBe(true)
    else expect(result.errors.map(error => error.locale)).toEqual(['de'])
  })

  it.each(['CANCELLED', 'DEADLINE_EXCEEDED'] as const)('preserves finished locale work when a dispatched adapter reports %s', async code => {
    const f = await fixture({ hello: 'Hello' }, { targetLocales: ['de', 'fr', 'it'] })
    f.respond(request => {
      if (request.targetLocale === 'fr') throw new ExecutionStoppedError(code)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Hallo' })) }
    })
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ translated: 1, failed: 0, pending: 2, toTranslate: 2, errors: [], sourceFilesWritten: 0 })
    expect(result.cancelled).toBe(code === 'CANCELLED' ? true : undefined)
    expect(result.deadlineExceeded).toBe(code === 'DEADLINE_EXCEEDED' ? true : undefined)
    expect(f.calls.map(request => request.targetLocale)).toEqual(['de', 'fr'])
    expect(await f.read()).toEqual({ hello: 'Hallo' })
    expect(await readdir(join(f.cwd, 'out'))).toEqual(['de.json'])
  })

  it('keeps shared batch term notes scoped through real adapter generation, retry and review', async () => {
    const f = await fixture({ mouse: 'Move the mouse', tree: 'Plant a tree' }, { adapter: 'ai', ai: { provider: 'google', review: true, batchSize: 1, termNotes: { Mouse: 'the pointing device, never the animal' } } })
    const model = scriptedModel([
      { json: { items: [{ id: '1', text: '' }] } },
      { json: { items: [{ id: '1', text: 'Bewege die Maus' }] } },
      { json: { items: [{ id: '1', text: 'Baum pflanzen' }] } },
    ])
    const reviewModel = scriptedModel([{ json: { confirmedIds: ['1'], corrections: [] } }, { json: { confirmedIds: ['1'], corrections: [] } }])
    const createAdapter: NonNullable<GroupedPipelineContext['createAdapter']> = config => {
      const adapter = new AiAdapter(AiConfigSchema.parse({ ...config.ai, apiKey: 'not-a-real-key', reviewModel: 'gemini-2.5-pro' }),
        translationConfig({ concurrency: 1, retries: 1, failureMode: 'continue' }), { model, reviewModel, pipePlurals: true, protectVueI18nSyntax: true })
      adapter.checkStatus = async () => ({ available: true })
      return adapter
    }
    expect(await runGroupedPipeline({ ...f.context, createAdapter })).toMatchObject({ translated: 2, pending: 0 })
    for (const calls of [model.doGenerateCalls, reviewModel.doGenerateCalls]) {
      const prompts = calls.map(call => JSON.stringify(call.prompt))
      expect(prompts.filter(prompt => prompt.includes('the pointing device, never the animal')).length).toBe(calls === model.doGenerateCalls ? 2 : 1)
      expect(prompts.find(prompt => prompt.includes('Plant a tree'))).not.toContain('noteRule')
    }
  })
})
