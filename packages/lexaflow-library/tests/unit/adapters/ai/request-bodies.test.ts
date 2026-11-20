import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAnthropic } from '@ai-sdk/anthropic'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import type { RateLimitClock } from '../../../../src/adapters/ai/rate-limit.js'
import type { TranslateBatchRequest } from '../../../../src/types/adapter.js'
import { FakeBatches } from './batch-fake.js'
import { translationConfig } from '../../../support/config.js'

vi.mock('../../../../src/utils/logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }))

/**
 * Golden HTTP bodies of every request kind. They are the Message Batch replay key and the prompt-cache prefix: a
 * refactor of how requests are built must keep them byte-identical.
 */

const MODEL = 'claude-haiku-5-5'
const BodySchema = z.object({ messages: z.array(z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })) })
const PayloadSchema = z.object({ items: z.array(z.looseObject({ id: z.string(), text: z.string().optional(), translation: z.string().optional(), pipeCategories: z.string().optional() })) })

type Item = z.infer<typeof PayloadSchema>['items'][number]
type Answer = (items: Item[], index: number) => unknown

function payloadOf(body: string): Item[] {
  const text = BodySchema.parse(JSON.parse(body)).messages.flatMap(message => message.content).map(part => part.text ?? '').join('')
  return PayloadSchema.parse(JSON.parse(text)).items
}

function message(json: unknown): Response {
  return new Response(JSON.stringify({
    id: 'msg_test', type: 'message', role: 'assistant', model: MODEL,
    content: [{ type: 'text', text: JSON.stringify(json) }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** Anthropic model whose HTTP calls are recorded and answered by `answer` */
function recordingModel(answer: Answer) {
  const bodies: string[] = []
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    if (typeof init?.body !== 'string') throw new Error('Unexpected request body')
    bodies.push(init.body)
    return message(answer(payloadOf(init.body), bodies.length - 1))
  }
  return { bodies, model: createAnthropic({ apiKey: 'not-a-real-key', baseURL: 'https://anthropic.test/v1', fetch })(MODEL) }
}

const isReview = (items: Item[]) => items.some(item => item.translation !== undefined)
const confirm = (items: Item[]) => ({ corrections: [], confirmedIds: items.map(item => item.id) })

function config(overrides: Record<string, unknown>) {
  return AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'not-a-real-key', tier: 'paid', model: MODEL, batchSize: 10, ...overrides })
}

const fixed: RateLimitClock = { now: () => Date.parse('2026-11-20T10:00:00.000Z'), sleep: async () => {} }

function adapterFor(overrides: Record<string, unknown>, models: { pipePlurals: boolean; pipePluralCategories: boolean }, answer: Answer) {
  const recorder = recordingModel(answer)
  const adapter = new AiAdapter(config(overrides), translationConfig({ concurrency: 1, retries: 2, failureMode: 'continue' }), {
    model: recorder.model, reviewModel: recorder.model, clock: fixed, priceLookup: () => 0.001,
    pipePlurals: models.pipePlurals, pipePluralCategories: models.pipePluralCategories, protectVueI18nSyntax: models.pipePlurals,
  })
  return { adapter, bodies: recorder.bodies }
}

const snapshot = (name: string, bodies: string[]) => expect(`${bodies.join('\n')}\n`).toMatchFileSnapshot(`__fixtures__/request-bodies/${name}.jsonl`)

describe('golden request bodies', () => {
  it("vue-i18n 'source' pipe plurals: translation, collected retry, single-item retry and review", async () => {
    const answers: Record<string, string> = {
      'Hello <x id="1">name</x>': 'Hallo',
      'Bye <x id="1">name</x>': 'Tschüss',
      'Open <x id="1">file</x>': 'Öffnen',
      'one car | <x id="1">count</x> cars': 'ein Auto | <x id="1">count</x> Autos',
      'Settings': 'Einstellungen',
    }
    const fixedAnswers: Record<string, string> = {
      'Hello <x id="1">name</x>': 'Hallo <x id="1">name</x>',
      'Bye <x id="1">name</x>': 'Tschüss <x id="1">name</x>',
      'Open <x id="1">file</x>': 'Öffnen',
    }
    let round = 0
    const { adapter, bodies } = adapterFor({ review: true }, { pipePlurals: true, pipePluralCategories: false }, (items) => {
      if (isReview(items)) return confirm(items)
      round++
      const sources = new Map(texts.map(text => [text.key, text.value]))
      return { items: items.map((item) => {
        const source = sources.get(String(item.key)) ?? ''
        const fixedAnswer = round === 1 ? undefined : fixedAnswers[source]
        return { id: item.id, text: round === 3 && source.startsWith('Open') ? 'Öffnen <x id="1">file</x>' : fixedAnswer ?? answers[source] ?? '' }
      }) }
    })
    const texts: TranslateBatchRequest['texts'] = [
      { id: 'app::hello', key: 'hello', value: 'Hello <x id="1">name</x>', context: 'Greeting' },
      { id: 'app::bye', key: 'bye', value: 'Bye <x id="1">name</x>' },
      { id: 'app::open', key: 'open', value: 'Open <x id="1">file</x>', maxLength: 40 },
      { id: 'app::cars', key: 'cars', value: 'one car | <x id="1">count</x> cars', pipePluralForms: 2 },
      { id: 'app::settings', key: 'settings', value: 'Settings' },
    ]
    const result = await adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'de', texts })
    expect(result.errors).toBeUndefined()
    expect(bodies).toHaveLength(5)
    await snapshot('vue-source', bodies)
  })

  it("vue-i18n 'cldr' pipe plurals with a flagged review, and lexaflow review", async () => {
    const { adapter, bodies } = adapterFor({ review: 'flagged' }, { pipePlurals: true, pipePluralCategories: true }, (items) => {
      if (isReview(items)) return confirm(items)
      return { items: items.map(item => item.pipeCategories === undefined
        ? { id: item.id, text: 'otwórz plik' }
        : { id: item.id, text: '', forms: [{ category: 'one', text: '1 plik' }, { category: 'few', text: '<x id="1">n</x> pliki' }, { category: 'many', text: '<x id="1">n</x> plików' }, { category: 'other', text: '<x id="1">n</x> pliku' }] }) }
    })
    const texts: TranslateBatchRequest['texts'] = [
      { id: 'app::open', key: 'open', value: 'Open file' },
      { id: 'app::files', key: 'files', value: '1 file | <x id="1">n</x> files', pipePluralForms: 4, pipePluralCategories: ['one', 'few', 'many', 'other'] },
    ]
    const result = await adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'pl', texts })
    expect(result.reviewFlagged).toEqual({ flagged: 1, total: 2 })
    await adapter.review({ sourceLocale: 'en', targetLocale: 'pl', texts: [
      { id: 'app::open', key: 'open', value: 'Open file', translation: 'otwórz plik', flags: ['capitalization: starts with lower case, the source with upper case'] },
    ] })
    // A plain and a plural translation request, the flagged review, the lexaflow review
    expect(bodies).toHaveLength(4)
    expect(bodies.map(body => body.includes('"forms"')).slice(0, 2)).toEqual([false, true])
    await snapshot('vue-cldr-flagged', bodies)
  })

  it('i18next plural members with review', async () => {
    const { adapter, bodies } = adapterFor({ review: true }, { pipePlurals: false, pipePluralCategories: false }, (items) => {
      if (isReview(items)) return confirm(items)
      return { items: items.map(item => ({ id: item.id, text: item.text === '{{count}} item' ? '{{count}} Element' : '{{count}} Elemente' })) }
    })
    const result = await adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'de', targetPluralForms: ['one', 'other'], texts: [
      { id: 'app::item_one', key: 'item_one', value: '{{count}} item', pluralForm: 'one' },
      { id: 'app::item_other', key: 'item_other', value: '{{count}} items', pluralForm: 'other' },
    ] })
    expect(result.translations).toHaveLength(2)
    expect(bodies).toHaveLength(2)
    await snapshot('i18next', bodies)
  })
})

describe('golden Message Batch request bodies', () => {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'lexaflow-bodies-')) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it.each([
    ['source', false],
    ['cldr', true],
  ] as const)("submits the first pass with %s pipe plurals", async (mode, categories) => {
    const client = new FakeBatches()
    const adapter = new AiAdapter(config({ review: false, batchSize: 2 }), translationConfig({ concurrency: 1, retries: 1, failureMode: 'continue' }), {
      batchClient: client, clock: fixed, pipePlurals: true, pipePluralCategories: categories, protectVueI18nSyntax: true,
    })
    const texts: TranslateBatchRequest['texts'] = [
      { id: 'app::hello', key: 'hello', value: 'Hello <x id="1">name</x>' },
      { id: 'app::files', key: 'files', value: '1 file | <x id="1">n</x> files', pipePluralForms: categories ? 4 : 2, ...(categories ? { pipePluralCategories: ['one', 'few', 'many', 'other'] } : {}) },
      { id: 'app::save', key: 'save', value: 'Save' },
    ]
    await adapter.batch!.prepare({ requests: [{ sourceLocale: 'en', targetLocale: 'pl', batch: true, texts }], stateFile: join(dir, '.lexaflow-batch.json'), timeoutMs: 60_000, signal: new AbortController().signal })
    const submitted = [...client.batches.values()].flatMap(batch => batch.requests)
    await snapshot(`batch-${mode}`, submitted.map(request => JSON.stringify(request)))
  })
})
