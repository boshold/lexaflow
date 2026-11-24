import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { APICallError } from 'ai'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { AgentError } from '../../src/adapters/ai/agent/errors.js'
import { createSubscriptionDefinition } from '../../src/adapters/ai/providers/subscription.js'
import { runGroupedPipeline, type GroupedPipelineContext } from '../../src/core/grouped-pipeline.js'
import { createGroupedQaService } from '../../src/core/grouped-qa.js'
import { parseGroupLock, serializeGroupLock } from '../../src/lock/v8-codec.js'
import { createEntryId, createGroupId } from '../../src/utils/identity.js'
import type { TranslationAdapter, TranslateBatchRequest } from '../../src/types/adapter.js'
import type { GroupConfig } from '../../src/types/group-engine.js'
import { scriptedModel, type ScriptedResponse } from '../unit/adapters/ai/mock-model.js'

const directories: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
const translated = (...texts: string[]): ScriptedResponse => ({ json: { items: texts.map((text, index) => ({ id: String(index + 1), text })) } })
const confirmed: ScriptedResponse = { json: { confirmedIds: ['1'], corrections: [] } }
async function fixture(source: unknown = { edit: 'Lieferung bearbeiten', open: 'Kran öffnen' }, patch: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(resolve('.grouped-inline-review-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify(source))
  const config = { sourceLocale: 'de', targetLocales: ['en'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'i18next',
    adapter: 'ai', ai: { provider: 'google', review: 'flagged' }, translation: { retries: 0 }, ...patch }
  const context: GroupedPipelineContext = { cwd, config, sources: [{ file: 'source.json', namespace: 'common' }] }
  const lock = async () => parseGroupLock(await readFile(join(cwd, '.lexaflow-lock.json'), 'utf8'), '.lexaflow-lock.json')
  const values = async (locale = 'en') => z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(join(cwd, 'out', `${locale}.json`), 'utf8')))
  const write = async (locale: string, values: unknown) => {
    await mkdir(join(cwd, 'out'), { recursive: true })
    await writeFile(join(cwd, 'out', `${locale}.json`), JSON.stringify(values))
  }
  return { cwd, context, config, lock, values, write }
}
function realAdapter(translations: ScriptedResponse[], reviews: ScriptedResponse[] = []) {
  const model = scriptedModel(translations)
  const reviewModel = scriptedModel(reviews)
  const requests: TranslateBatchRequest[] = []
  const createAdapter = (config: GroupConfig) => {
    const adapter = new AiAdapter(AiConfigSchema.parse({ ...config.ai, provider: 'google', apiKey: 'not-a-real-key' }), config.translation,
      { model, reviewModel, interpolation: config.interpolation, qa: config.qa, pipePlurals: config.outputFormat !== 'i18next',
        pipePluralCategories: config.output.pipePlurals === 'cldr', protectVueI18nSyntax: config.outputFormat !== 'i18next' })
    adapter.checkStatus = async () => ({ available: true })
    const translateBatch = adapter.translateBatch.bind(adapter)
    adapter.translateBatch = request => { requests.push(request); return translateBatch(request) }
    return adapter
  }
  return { createAdapter, model, reviewModel, requests }
}
const reviewPayload = (model: ReturnType<typeof scriptedModel>) => model.doGenerateCalls.map(call => {
  const text = call.prompt.filter(message => message.role === 'user').flatMap(message => message.content)
    .flatMap(part => part.type === 'text' ? [part.text] : []).join('')
  return z.object({ items: z.array(z.object({ id: z.string(), flags: z.array(z.string()) })) }).parse(JSON.parse(text))
})
const editId = createEntryId({ namespace: 'common', key: 'edit' })
const editGroup = createGroupId('common', ['edit'])

async function requestForEdit(f: Awaited<ReturnType<typeof fixture>>, locale = 'en', force = false) {
  const translateBatch = vi.fn(async (request: TranslateBatchRequest) => ({
    translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Edit delivery' })),
  }))
  const adapter: TranslationAdapter = { name: 'evidence-fixture', validateConfig() {}, checkStatus: async () => ({ available: true }), translateBatch }
  const result = await runGroupedPipeline({ ...f.context, adapter }, { locales: [locale], keys: 'edit', force })
  expect(result).toMatchObject({ translated: 1, failed: 0 })
  expect(translateBatch).toHaveBeenCalledTimes(1)
  const request = translateBatch.mock.calls[0]?.[0]
  if (request === undefined) throw new Error('Expected inline review request')
  return request
}

describe('inline flagged review in the grouped pipeline', () => {
  it('reviews leftover info findings and writes verified corrections with the real AI adapter', async () => {
    const f = await fixture()
    const adapter = realAdapter([translated('Edit Lieferung', 'Open crane')], [{ json: { confirmedIds: [], corrections: [{ id: '1', text: 'Edit delivery', reason: 'German word left' }] } }])
    const result = await runGroupedPipeline({ ...f.context, createAdapter: adapter.createAdapter })
    expect(result).toMatchObject({ translated: 2, failed: 0, reviewFlagged: { en: { flagged: 1, total: 2 } } })
    expect(await f.values()).toEqual({ edit: 'Edit delivery', open: 'Open crane' })
    expect(reviewPayload(adapter.reviewModel)[0]?.items.map(item => item.flags)).toEqual([['leftover: source-language words: Lieferung']])
    expect(JSON.stringify(adapter.reviewModel.doGenerateCalls)).not.toContain('Kran öffnen')
  })

  it('retries an answer the write gate would refuse with the gate reason and writes the good retry', async () => {
    const f = await fixture({ open: 'Kran öffnen' }, { outputFormat: 'vue-i18n', ai: { provider: 'google', review: false }, translation: { retries: 1 } })
    const adapter = realAdapter([translated('Open { crane'), translated('Open crane')])
    const result = await runGroupedPipeline({ ...f.context, createAdapter: adapter.createAdapter })
    expect(result).toMatchObject({ translated: 1, failed: 0 })
    expect(await f.values()).toEqual({ open: 'Open crane' })
    expect(JSON.stringify(adapter.model.doGenerateCalls[1]?.prompt).match(/problem[^}]{0,300}/)?.[0]).toContain('Protected literal tokens')
    expect(JSON.stringify(adapter.model.doGenerateCalls[1]?.prompt)).toContain('keep every <x> token of the source unchanged')
  })

  it('writes and locks paid translations when the review model is missing, then stops fatal', async () => {
    const f = await fixture({ edit: 'Lieferung bearbeiten', open: 'Kran öffnen' }, { ai: { provider: 'google', review: 'flagged', reviewModel: 'gemini-typo' } })
    const missing = new APICallError({ message: 'models/gemini-typo is not found', url: 'https://example.invalid', requestBodyValues: {}, statusCode: 404,
      responseBody: JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'models/gemini-typo is not found' } }), isRetryable: false })
    const adapter = realAdapter([translated('Edit Lieferung', 'Open crane')], [missing])
    const result = await runGroupedPipeline({ ...f.context, createAdapter: adapter.createAdapter })
    expect(result.stopped).toMatchObject({ reason: 'fatal', message: expect.stringContaining('review model "gemini-typo"') })
    expect(result.stopped?.message).toContain('every value of en was written')
    expect(await f.values()).toEqual({ edit: 'Edit Lieferung', open: 'Open crane' })
    expect(Object.keys((await f.lock()).groups)).toHaveLength(2)
    expect(adapter.reviewModel.doGenerateCalls).toHaveLength(1)

    const rerun = realAdapter([])
    expect(await runGroupedPipeline({ ...f.context, createAdapter: rerun.createAdapter })).toMatchObject({ translated: 0 })
    expect(rerun.requests).toHaveLength(0)
  })

  it('uses unselected catalog output evidence to identify native target words before key filters', async () => {
    const f = await fixture({ edit: 'Lieferung bearbeiten', evidence: 'Baum pflanzen' })
    await f.write('en', { evidence: 'Lieferung' })
    const adapter = realAdapter([translated('Edit Lieferung')])
    expect(await runGroupedPipeline({ ...f.context, createAdapter: adapter.createAdapter }, { keys: 'edit' })).toMatchObject({ translated: 1, reviewFlagged: { en: { flagged: 0, total: 1 } } })
    expect(adapter.reviewModel.doGenerateCalls).toHaveLength(0)
    expect(adapter.requests[0]?.texts.map(text => text.key)).toEqual(['edit'])
    expect(adapter.requests[0]?.leftover?.index.find('Lieferung bearbeiten', 'Edit Lieferung')).toEqual([])
  })

  it('uses unselected other-locale outputs, excludes source-language targets, and keeps original snapshot evidence', async () => {
    const source = 'Bitte Lieferung bearbeiten'
    const f = await fixture({ edit: source }, { targetLocales: ['en', 'fr', 'es', 'de-AT'] })
    await f.write('fr', { edit: source })
    await f.write('es', { edit: source })
    await f.write('de-AT', { edit: 'Ignored source-language evidence' })
    const adapter = realAdapter([translated('Edit Lieferung')])
    expect(await runGroupedPipeline({ ...f.context, createAdapter: adapter.createAdapter }, { locales: ['en'], keys: 'edit' })).toMatchObject({ translated: 1, reviewFlagged: { en: { flagged: 0, total: 1 } } })
    expect(adapter.requests[0]?.leftover?.otherTargets?.(editId)).toEqual([source, source])
    expect(adapter.requests[0]?.unchangedElsewhere?.(editId)).toEqual({ unchanged: 2, total: 2 })
    expect(adapter.reviewModel.doGenerateCalls).toHaveLength(0)
    expect(await f.values('fr')).toEqual({ edit: source })
  })

  it('splits observed plural evidence by member and handles collapsed and invalid outputs', async () => {
    const f = await fixture({ edit: 'Lieferung bearbeiten', amount: { $one: 'Ein Betrag', $other: 'Viele Beträge' } }, {
      outputFormat: 'vue-i18n', targetLocales: ['en', 'es', 'fr', 'it', 'pl', 'de-AT'],
    })
    await f.write('en', { amount: 'Own single | Own multiple' })
    await f.write('es', { amount: 'Un importe  |  Varios importes' })
    await f.write('fr', { amount: 'Même montant' })
    await f.write('it', { amount: 'Uno | Due | Tre' })
    await f.write('de-AT', { amount: 'Ein Betrag | Viele Beträge' })

    const request = await requestForEdit(f)
    const one = createEntryId({ namespace: 'common', key: 'amount', pluralForm: 'one' })
    const other = createEntryId({ namespace: 'common', key: 'amount', pluralForm: 'other' })
    expect(request.leftover?.otherTargets?.(one)).toEqual(['Un importe', 'Même montant'])
    expect(request.leftover?.otherTargets?.(other)).toEqual(['Varios importes', 'Même montant'])
    expect(request.unchangedElsewhere?.(one)).toEqual({ unchanged: 0, total: 2 })
    expect(request.unchangedElsewhere?.(other)).toEqual({ unchanged: 0, total: 2 })
    expect(request.leftover?.otherTargets?.('unknown')).toEqual([])
    expect(request.unchangedElsewhere?.('unknown')).toEqual({ unchanged: 0, total: 0 })
    expect(request.reviewedChecks?.('unknown', 'Any value')).toEqual(new Set())
    expect(request.reviewedChecks?.(other, 'Invalid plural memory')).toEqual(new Set())
  })

  it('disables leftover evidence when source and target share a language', async () => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' }, { targetLocales: ['de-AT', 'en'] })
    await f.write('en', { edit: 'Edit delivery' })
    const request = await requestForEdit(f, 'de-AT')
    expect(request.leftover).toBeUndefined()
    expect(request.consistency).toBeDefined()
    expect(request.unchangedElsewhere?.(editId)).toEqual({ unchanged: 0, total: 1 })
  })

  it.each([
    { outputFormat: 'vue-i18n', reference: 'Lieferung {name} bearbeiten @:common.status' },
    { outputFormat: 'i18next', reference: 'Lieferung {{name}} bearbeiten $t(common.status)' },
  ])('normalizes $outputFormat output syntax when comparing evidence', async ({ outputFormat, reference }) => {
    const link = outputFormat === 'i18next' ? '$t(common.status)' : '@:common.status'
    const f = await fixture({
      edit: 'Lieferung bearbeiten',
      label: `Lieferung {{name}} bearbeiten ${link}`,
    }, { outputFormat, targetLocales: ['en', 'fr'] })
    await f.write('fr', { label: reference })
    const request = await requestForEdit(f)
    const label = createEntryId({ namespace: 'common', key: 'label' })
    expect(request.unchangedElsewhere?.(label)).toEqual({ unchanged: 1, total: 1 })
  })

  it('reuses review checks for HTML explicitly allowed by the Nuxt output policy', async () => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' }, { outputFormat: 'nuxt-i18n', validation: { htmlMessages: 'allow' } })
    const html = '<strong>Edit Lieferung</strong>'
    const adapter: TranslationAdapter = { name: 'html-evidence-fixture', validateConfig() {}, checkStatus: async () => ({ available: true }),
      translateBatch: async request => ({
        translations: request.texts.map(text => ({ id: text.id, translatedValue: html })),
        reviewAccepted: [{ id: editId, checks: ['leftover'] }],
      }),
    }
    expect(await runGroupedPipeline({ ...f.context, adapter })).toMatchObject({ translated: 1, failed: 0 })
    expect((await f.lock()).groups[editGroup]?.targets.en?.reviewed?.checks).toEqual(['leftover'])
    const request = await requestForEdit(f, 'en', true)
    expect(request.reviewedChecks?.(editId, html)).toEqual(new Set(['leftover']))
  })

  it.each([
    { inconsistent: 'off', unchanged: 'info' },
    { inconsistent: 'warning', unchanged: 'off' },
    { inconsistent: 'off', unchanged: 'off' },
  ])('offers only the evidence enabled by inconsistent=$inconsistent and unchanged=$unchanged', async ({ inconsistent, unchanged }) => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' }, { qa: { severity: { leftover: 'off', inconsistent, unchanged } } })
    const request = await requestForEdit(f)
    expect(request.leftover).toBeUndefined()
    expect(request.consistency !== undefined).toBe(inconsistent !== 'off' || unchanged !== 'off')
    expect(request.unchangedElsewhere !== undefined).toBe(unchanged !== 'off')
  })

  it.each([true, false, 'off', 'handwritten'] as const)('does not build flagged review evidence when disabled: %s', async mode => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' }, {
      ai: { provider: 'google', review: mode === true || mode === false ? mode : 'flagged' },
      ...(mode === 'off' ? { qa: { severity: { leftover: 'off', inconsistent: 'off', unchanged: 'off' } } } : {}),
      ...(mode === 'handwritten' ? { handWrittenLocales: ['en'] } : {}),
    })
    const adapter = realAdapter([translated('Edit delivery')], mode === true ? [confirmed] : [])
    await runGroupedPipeline({ ...f.context, createAdapter: adapter.createAdapter })
    expect(adapter.requests[0]?.leftover).toBeUndefined()
    if (mode !== 'off') expect(adapter.requests[0]?.consistency).toBeUndefined()
    expect(adapter.requests[0]?.unchangedElsewhere).toBeUndefined()
    if (mode === 'handwritten') expect(adapter.requests[0]?.skipReview).toBe(true)
  })

  it('uses full-catalog majority consistency even when only the new key is selected', async () => {
    const source = (keys: string[]) => Object.fromEntries(keys.map(key => [key, 'Änderungen speichern']))
    const f = await fixture(source(['a', 'b', 'c']))
    const first = realAdapter([translated('Save changes')])
    expect(await runGroupedPipeline({ ...f.context, createAdapter: first.createAdapter })).toMatchObject({ translated: 3 })
    await writeFile(join(f.cwd, 'source.json'), JSON.stringify(source(['a', 'b', 'c', 'd'])))
    const second = realAdapter([translated('Store edits')], [{ json: { confirmedIds: [], corrections: [{ id: '1', text: 'Save changes', reason: 'Align wording' }] } }])
    expect(await runGroupedPipeline({ ...f.context, createAdapter: second.createAdapter }, { keys: 'd' })).toMatchObject({ translated: 1, reviewFlagged: { en: { flagged: 1, total: 1 } } })
    expect(reviewPayload(second.reviewModel)[0]?.items[0]?.flags).toEqual(['inconsistent: same source is translated as "Save changes" in 3 other values'])
    expect((await f.values()).d).toBe('Save changes')
  })

  it('persists confirmed inline checks and reuses them for the same complete value/input/policy', async () => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' })
    for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['commit', '-q', '-m', 'source']]) {
      execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: f.cwd, stdio: 'ignore' })
    }
    const first = realAdapter([translated('Edit Lieferung')], [confirmed])
    await runGroupedPipeline({ ...f.context, createAdapter: first.createAdapter })
    const previous = (await f.lock()).groups[editGroup]?.targets.en
    expect(previous?.reviewed?.checks).toEqual(['leftover'])
    const second = realAdapter([translated('Edit Lieferung')])
    expect(await runGroupedPipeline({ ...f.context, createAdapter: second.createAdapter }, { force: true })).toMatchObject({ translated: 1, failed: 0, reviewFlagged: { en: { flagged: 0, total: 1 } } })
    expect(second.reviewModel.doGenerateCalls).toHaveLength(0)
    expect((await f.lock()).groups[editGroup]?.targets.en?.reviewed).toEqual(previous?.reviewed)
    const qa = await createGroupedQaService(f.context)({ since: 'HEAD' })
    expect(qa.findings).toEqual(expect.arrayContaining([expect.objectContaining({ check: 'leftover', reviewed: true })]))
    expect(qa.newFindings?.map(finding => `${finding.check}:${finding.reviewed === true}`)).toEqual(['leftover:true'])
    expect(qa).toMatchObject({ errors: 0, warnings: 0, reviewed: 1 })
  })

  it('reconstructs tokenized provisional Vue candidates in output context before reusing memory', async () => {
    const f = await fixture({ edit: 'Lieferung {{ name }} bearbeiten' }, { outputFormat: 'vue-i18n' })
    const answer = translated('Edit Lieferung <x id="1">name</x>')
    const first = realAdapter([answer], [confirmed])
    await runGroupedPipeline({ ...f.context, createAdapter: first.createAdapter })
    expect(await f.values()).toEqual({ edit: 'Edit Lieferung { name }' })
    const second = realAdapter([answer])
    expect(await runGroupedPipeline({ ...f.context, createAdapter: second.createAdapter }, { force: true })).toMatchObject({ translated: 1, reviewFlagged: { en: { flagged: 0, total: 1 } } })
    expect(second.reviewModel.doGenerateCalls).toHaveLength(0)
  })

  it('persists checks that still flag a corrected candidate', async () => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' }, { ai: { provider: 'google', review: 'flagged', glossary: { en: { Lieferung: 'delivery' } } } })
    const adapter = realAdapter([translated('Edit shipment')], [{ json: { confirmedIds: [], corrections: [{ id: '1', text: 'edit delivery', reason: 'Glossary term' }] } }])
    await runGroupedPipeline({ ...f.context, createAdapter: adapter.createAdapter })
    expect(await f.values()).toEqual({ edit: 'edit delivery' })
    expect((await f.lock()).groups[editGroup]?.targets.en?.reviewed?.checks).toEqual(['capitalization'])
    expect((await createGroupedQaService(f.context)()).findings).toEqual(expect.arrayContaining([expect.objectContaining({ check: 'capitalization', reviewed: true })]))
  })

  it('reviews only a newly unaccepted check and preserves matching previously accepted checks', async () => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' }, { ai: { provider: 'google', review: 'flagged', glossary: { en: { Lieferung: 'delivery' } } } })
    await runGroupedPipeline({ ...f.context, createAdapter: realAdapter([translated('edit shipment')], [confirmed]).createAdapter })
    const lock = await f.lock()
    const previous = lock.groups[editGroup]?.targets.en
    if (!previous?.reviewed) throw new Error('Expected initial review acceptance')
    await writeFile(join(f.cwd, '.lexaflow-lock.json'), serializeGroupLock({ ...lock, groups: { ...lock.groups,
      [editGroup]: { targets: { ...lock.groups[editGroup]?.targets, en: { ...previous, reviewed: { ...previous.reviewed, checks: ['glossary'] } } } },
    } }))
    const adapter = realAdapter([translated('edit shipment')], [confirmed])
    await runGroupedPipeline({ ...f.context, createAdapter: adapter.createAdapter }, { force: true })
    expect(reviewPayload(adapter.reviewModel)[0]?.items[0]?.flags.map(flag => flag.split(':')[0])).toEqual(['capitalization'])
    expect((await f.lock()).groups[editGroup]?.targets.en?.reviewed?.checks).toEqual(['capitalization', 'glossary'])
  })

  it.each(['policy', 'input', 'value'] as const)('invalidates matching-output review memory when %s changes', async change => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' })
    await runGroupedPipeline({ ...f.context, createAdapter: realAdapter([translated('Edit Lieferung')], [confirmed]).createAdapter })
    const config = change === 'policy' ? { ...f.config, ai: { provider: 'google', review: 'flagged', termNotes: { Lieferung: 'Product shipment' } } } : f.config
    if (change === 'input') await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ edit: { $value: 'Lieferung bearbeiten', $note: 'New instruction' } }))
    const adapter = realAdapter([translated(change === 'value' ? 'Change Lieferung' : 'Edit Lieferung')], [confirmed])
    expect(await runGroupedPipeline({ ...f.context, config, createAdapter: adapter.createAdapter }, { force: true })).toMatchObject({ translated: 1, reviewFlagged: { en: { flagged: 1, total: 1 } } })
    expect(adapter.reviewModel.doGenerateCalls).toHaveLength(1)
  })

  it.each(['failed', 'dropped'] as const)('does not mint memory for %s inline review', async kind => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' }, { ai: { provider: 'google', review: 'flagged', glossary: { en: { Lieferung: 'delivery' } } } })
    const adapter = realAdapter([translated('Edit shipment')], [kind === 'failed' ? new Error('Reviewer unavailable') : { json: { confirmedIds: [], corrections: [{ id: '1', text: '', reason: 'Invalid blank' }] } }])
    expect(await runGroupedPipeline({ ...f.context, createAdapter: adapter.createAdapter })).toMatchObject({ translated: 1, failed: 0 })
    expect((await f.lock()).groups[editGroup]?.targets.en?.reviewed).toBeUndefined()
  })

  it.each([false, true])('requires explicit complete plural-member acceptance before recording whole-group checks (complete=%s)', async complete => {
    const f = await fixture({ amount: { $one: 'Eine Lieferung', $other: 'Viele Lieferungen' } }, { outputFormat: 'vue-i18n',
      ai: { provider: 'google', review: 'flagged', glossary: { en: { Lieferung: 'delivery', ...(complete ? { Lieferungen: 'deliveries' } : {}) } } } })
    const adapter = realAdapter([translated('One shipment', 'Many shipments')], [{ json: { corrections: [], confirmedIds: complete ? ['1', '2'] : ['1'] } }])
    expect(await runGroupedPipeline({ ...f.context, createAdapter: adapter.createAdapter })).toMatchObject({ translated: 1, failed: 0 })
    const target = (await f.lock()).groups[createGroupId('common', ['amount'])]?.targets.en
    if (complete) expect(target?.reviewed?.checks).toEqual(['glossary'])
    else expect(target?.reviewed).toBeUndefined()
    expect(reviewPayload(adapter.reviewModel)[0]?.items).toHaveLength(complete ? 2 : 1)
  })

  it('preserves unrelated existing group state and memory under key selection', async () => {
    const f = await fixture({ edit: 'Lieferung bearbeiten', other: 'Lieferung bearbeiten' })
    await runGroupedPipeline({ ...f.context, createAdapter: realAdapter([translated('Edit Lieferung')], [confirmed]).createAdapter })
    const before = (await f.lock()).groups[createGroupId('common', ['other'])]
    const adapter = realAdapter([translated('Edit Lieferung')])
    await runGroupedPipeline({ ...f.context, createAdapter: adapter.createAdapter }, { force: true, keys: 'edit' })
    expect((await f.lock()).groups[createGroupId('common', ['other'])]).toEqual(before)
    expect(adapter.reviewModel.doGenerateCalls).toHaveLength(0)
  })

  it.each([false, true])('filters unknown checks and refuses duplicate member acceptance reports (duplicate=%s)', async duplicate => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' })
    const adapter: TranslationAdapter = { name: 'fake', validateConfig() {}, checkStatus: async () => ({ available: true }), translateBatch: async request => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Edit shipment' })),
      reviewAccepted: [{ id: editId, checks: ['glossary', 'invented'] }, ...(duplicate ? [{ id: editId, checks: ['glossary'] }] : [])],
    }) }
    await runGroupedPipeline({ ...f.context, adapter })
    expect((await f.lock()).groups[editGroup]?.targets.en?.reviewed?.checks).toEqual(duplicate ? undefined : ['glossary'])
  })

  it('retains prior review state when a reported accepted candidate fails the final structural gate', async () => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' })
    await runGroupedPipeline({ ...f.context, createAdapter: realAdapter([translated('Edit Lieferung')], [confirmed]).createAdapter })
    const before = (await f.lock()).groups[editGroup]
    const adapter: TranslationAdapter = { name: 'invalid-test', validateConfig() {}, checkStatus: async () => ({ available: true }), translateBatch: async request => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Broken {{extra}}' })), reviewAccepted: [{ id: editId, checks: ['leftover'] }],
    }) }
    expect(await runGroupedPipeline({ ...f.context, adapter }, { force: true })).toMatchObject({ translated: 0, failed: 1 })
    expect((await f.lock()).groups[editGroup]).toEqual(before)
    expect(await f.values()).toEqual({ edit: 'Edit Lieferung' })
  })

  it.each([false, true])('uses submitted clone member IDs when source-anchor output is retained (missing=%s)', async missing => {
    const f = await fixture({ amount: { $other: 'Eintrag' } }, { targetLocales: ['pl'], ai: { provider: 'google', review: false } })
    const adapter: TranslationAdapter = { name: 'clone-test', validateConfig() {}, checkStatus: async () => ({ available: true }), translateBatch: async request => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Wpis' })),
    }) }
    await runGroupedPipeline({ ...f.context, adapter })
    const before = await f.values('pl')
    const { amount_one: _missing, ...retained } = before
    await f.write('pl', retained)
    const calls: TranslateBatchRequest[] = []
    adapter.translateBatch = async request => {
      calls.push(request)
      return { translations: missing ? [] : request.texts.map(text => ({ id: text.id, translatedValue: 'Jeden wpis' })) }
    }
    expect(await runGroupedPipeline({ ...f.context, adapter })).toMatchObject({ translated: missing ? 0 : 1, failed: missing ? 1 : 0, pending: missing ? 1 : 0 })
    expect(calls[0]?.texts.map(text => text.pluralForm)).toEqual(['one'])
    expect((await f.values('pl')).amount_other).toBe('Wpis')
    expect((await f.values('pl')).amount_one).toBe(missing ? undefined : 'Jeden wpis')
  })

  it('does not borrow an anchor member echo for a different generated plural group', async () => {
    const f = await fixture({ amount: { $other: 'Eintrag' } }, { targetLocales: ['pl'], ai: { provider: 'google', review: false } })
    const adapter: TranslationAdapter = { name: 'clone-echo-test', validateConfig() {}, checkStatus: async () => ({ available: true }), translateBatch: async request => ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Wpis' })),
      acceptedEchoIds: request.texts.filter(text => text.pluralForm === 'other').map(text => text.id), acceptedEchoes: 1,
    }) }
    const result = await runGroupedPipeline({ ...f.context, adapter })
    expect(result.failed).toBe(0)
    expect(result.acceptedEchoes).toEqual({ pl: 1 })
    expect(result.acceptedEchoIds).toEqual({ pl: [createGroupId('common', ['amount_other'])] })
  })

  it.each([false, true])('halts safely on fatal tool use, retaining earlier completed work only (previous=%s)', async previous => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' }, { targetLocales: ['en', 'fr', 'es'], translation: { failureMode: 'continue' } })
    const calls: string[] = []
    const adapter: TranslationAdapter = { name: 'fatal-test', validateConfig() {}, checkStatus: async () => ({ available: true }), translateBatch: async request => {
      calls.push(request.targetLocale)
      if (!previous || request.targetLocale === 'fr') throw new Error('AI_AGENT_TOOL_USE: SECRET_SENTINEL_tool_payload and prompt')
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: 'Edit delivery' })),
        usage: { requests: 1, inputTokens: 10, outputTokens: 5, costUsd: 0, paidEquivalentUsd: null, model: 'fake' } }
    } }
    const result = await runGroupedPipeline({ ...f.context, adapter })
    expect(result).toMatchObject({ translated: previous ? 1 : 0, failed: 1, pending: previous ? 2 : 3, sourceFilesWritten: 0 })
    expect(calls).toEqual(previous ? ['en', 'fr'] : ['en'])
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'AI_AGENT_TOOL_USE', message: 'AI_AGENT_TOOL_USE' })]))
    expect(JSON.stringify(result)).not.toContain('SECRET_SENTINEL')
    if (previous) {
      expect(result.usage?.total.requests).toBe(1)
      expect(await f.values()).toEqual({ edit: 'Edit delivery' })
    } else {
      await expect(readFile(join(f.cwd, '.lexaflow-lock.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readdir(join(f.cwd, 'out'))).toEqual([])
    }
    await expect(readFile(join(f.cwd, 'out/fr.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(f.cwd, 'out/es.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(f.cwd, 'out/de.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('retains the real AI adapter fatal-tool halt without exposing its exception payload', async () => {
    const f = await fixture({ edit: 'Lieferung bearbeiten' }, { targetLocales: ['en', 'fr'], ai: { provider: 'codex', review: false } })
    const model = scriptedModel([new AgentError('tool-use', 'SECRET_SENTINEL command payload')])
    const meta = createSubscriptionDefinition('codex', { preflight: async () => {}, run: async () => { throw new Error('Unexpected runner call') } }, 'none').meta
    const requests: string[] = []
    const createAdapter = (config: GroupConfig) => {
      const adapter = new AiAdapter(AiConfigSchema.parse({ ...config.ai, provider: 'codex' }), config.translation, { model, meta, interpolation: config.interpolation })
      adapter.checkStatus = async () => ({ available: true })
      const translateBatch = adapter.translateBatch.bind(adapter)
      adapter.translateBatch = request => { requests.push(request.targetLocale); return translateBatch(request) }
      return adapter
    }
    const result = await runGroupedPipeline({ ...f.context, createAdapter })
    expect(result).toMatchObject({ translated: 0, pending: 2, failed: 1, sourceFilesWritten: 0 })
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'AI_AGENT_TOOL_USE', message: 'AI_AGENT_TOOL_USE' })]))
    expect(JSON.stringify(result)).not.toContain('SECRET_SENTINEL')
    expect(requests).toEqual(['en'])
    expect(model.doGenerateCalls).toHaveLength(1)
    await expect(readFile(join(f.cwd, '.lexaflow-lock.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
