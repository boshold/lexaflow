import { describe, expect, it, vi } from 'vitest'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import { verifyItem } from '../../../../src/adapters/ai/verify.js'
import { buildDefaultConfig } from '../../../../src/config/defaults.js'
import { admitCandidate, type AdmissionResult } from '../../../../src/core/checks/admission.js'
import { validateCandidateGroup } from '../../../../src/core/message-gate.js'
import { renderGroupedMessage } from '../../../../src/emitters/grouped.js'
import { restoreMemberAnswer } from '../../../../src/core/checks/admission.js'
import { buildRuntimeGroups } from '../../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../../src/core/source-catalog.js'
import { tokenize } from '../../../../src/core/tokenizer.js'
import type { TranslateBatchRequest } from '../../../../src/types/adapter.js'
import type { LexaflowConfig } from '../../../../src/types/config.js'
import type { RuntimeGroup } from '../../../../src/types/runtime-group.js'
import { scriptedModel, translatorModel, type ScriptedResponse } from './mock-model.js'
import { translationConfig } from '../../../support/config.js'

vi.mock('../../../../src/utils/logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }))

const translation = translationConfig({ concurrency: 1, retries: 2, failureMode: 'continue' })
const config = (overrides: Record<string, unknown> = {}) => AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false, ...overrides })
const answer = (text: string): ScriptedResponse => ({ json: { items: [{ id: '1', text }] } })
const promptOf = (model: ReturnType<typeof scriptedModel>, index: number) => JSON.stringify(model.doGenerateCalls[index]?.prompt ?? [])

function group(value: string): RuntimeGroup {
  const lexaflow: LexaflowConfig = { ...buildDefaultConfig(), sourceLocale: 'en', targetLocales: ['de'], outputFormat: 'vue-i18n', outputDir: '/project/output' }
  const parsed = buildSourceCatalog({ message: value }, { file: '/project/source.en.json', namespace: '' })
  const found = buildRuntimeGroups(parsed.entries, new Map([[parsed.file, parsed.tree]]), lexaflow)[0]
  if (!found) throw new Error('Missing test group')
  return found
}

const sourceOf = (runtime: RuntimeGroup) => requestFor(runtime).texts[0]?.value ?? ''

/** A request for one group, admitted the way the engine admits it */
function requestFor(runtime: RuntimeGroup, policy = { qa: {}, htmlMessages: 'reject' as const }): TranslateBatchRequest {
  const member = runtime.members[0]
  if (!member) throw new Error('Missing member')
  return {
    sourceLocale: 'en', targetLocale: 'de',
    texts: [{ id: member.id, key: 'message', value: tokenize(member.entry.value, runtime.render.sourceInterpolation, { protectVueI18nSyntax: true }).tokenized }],
    admit: (answers, producer) => new Map([...answers.keys()].map(id => [id, admitCandidate({ group: runtime, answers, policy: { ...policy, producer } })])),
  }
}

const gateAccepts = (runtime: RuntimeGroup, text: string) => {
  const member = runtime.members[0]
  if (!member) throw new Error('Missing member')
  return validateCandidateGroup(runtime, renderGroupedMessage(runtime, new Map([[member.id, restoreMemberAnswer(runtime, member, text)]])), { producer: 'translation', qa: {}, htmlMessages: 'reject' }).accepted
}

describe('AiAdapter admission', () => {
  it('never accepts a candidate the write gate refuses, and fails it with the gate reason', async () => {
    const runtime = group('Hello {name}')
    // A stray pipe passes the structure checks but makes a non-plural vue-i18n message plural
    const refused = `Hallo |${sourceOf(runtime).slice('Hello'.length)}`
    expect(verifyItem({ source: sourceOf(runtime), translation: refused, interpolation: runtime.render.interpolation, protectVueI18nSyntax: true }).ok).toBe(true)
    expect(gateAccepts(runtime, refused)).toBe(false)
    const model = scriptedModel([answer(refused), answer(refused), answer(refused)])
    const adapter = new AiAdapter(config(), translation, { model, pipePlurals: true, protectVueI18nSyntax: true })
    const result = await adapter.translateBatch(requestFor(runtime))
    expect(result.translations).toEqual([])
    expect(result.errors?.[0]?.error).toContain('write exactly the requested plural forms separated by |')
    expect(result.errors?.[0]?.error).not.toContain('Candidate refused by mandatory gate')
    expect(promptOf(model, 1)).toContain('write exactly the requested plural forms separated by |')
  })

  it('accepts the retried answer once admission admits it', async () => {
    const runtime = group('Hello {name}')
    const tail = sourceOf(runtime).slice('Hello'.length)
    const model = scriptedModel([answer(`Hallo |${tail}`), answer(`Hallo${tail}`)])
    const adapter = new AiAdapter(config(), translation, { model, pipePlurals: true, protectVueI18nSyntax: true })
    const result = await adapter.translateBatch(requestFor(runtime))
    expect(result.translations.map(item => item.translatedValue)).toEqual([`Hallo${tail}`])
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('fails a blocked answer without another request', async () => {
    const blocked: AdmissionResult = { ok: false, code: 'SOURCE_MESSAGE_INVALID', reason: 'source message is invalid', disposition: 'block', failures: [{ code: 'SOURCE_MESSAGE_INVALID', reason: 'source message is invalid', disposition: 'block' }] }
    const model = scriptedModel([answer('Hallo')])
    const adapter = new AiAdapter(config(), translation, { model })
    const result = await adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'de', texts: [{ id: 'a', key: 'a', value: 'Hello' }], admit: answers => new Map([...answers.keys()].map(id => [id, blocked])) })
    expect(result.errors).toEqual([{ id: 'a', error: 'verify: source message is invalid' }])
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('spends at most the soft retry budget on soft findings, then accepts them', async () => {
    let calls = 0
    // Every answer adds a stray double quote: a soft admission finding (quotes), not enforced by the write gate
    const model = translatorModel((items) => { calls++; return items.map(item => ({ id: item.id, text: `Datei "${item.text.replace(/\D+/g, '')}` })) })
    const adapter = new AiAdapter(config({ batchSize: 50 }), { ...translation, retries: 1 }, { model })
    const texts = Array.from({ length: 40 }, (_, index) => ({ id: `k${index}`, key: `k${index}`, value: `File ${index}` }))
    const result = await adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'de', texts })
    expect(result.translations).toHaveLength(40)
    // One translation request and one collected retry request for the 5 soft retries of the budget
    expect(calls).toBe(2)
    // 40 first answers: 5 sent back, 35 accepted; the 5 retried answers keep the finding and are accepted too
    expect(result.diagnostics).toEqual([{ code: 'ADMISSION_SOFT_BUDGET_EXHAUSTED', severity: 'info', locale: 'de',
      message: 'soft retry budget used up: 40 answer(s) accepted with soft findings; qa reports them' }])
  })
})
