import { ExecutionCleanupError } from '../../../../src/core/execution-control.js'
import { readingPlan } from '../../../../src/adapters/ai/meaning-reading.js'
import { APICallError } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { UNCALIBRATED_RANGE } from '../../../../src/adapters/ai/calibration.js'
import { resolveProvider } from '../../../../src/adapters/ai/providers/index.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import { ConfigError } from '../../../../src/core/errors.js'
import type { TranslateBatchRequest } from '../../../../src/types/adapter.js'
import type { AiConfig, TranslationConfig } from '../../../../src/types/config.js'
import { z } from 'zod'
import { AgentError } from '../../../../src/adapters/ai/agent/errors.js'
import type { AgentRunner, AgentRunRequest, AgentRunResult } from '../../../../src/adapters/ai/agent/language-model.js'
import { estimateAiRequest } from '../../../../src/adapters/ai/estimate.js'
import { createSubscriptionDefinition } from '../../../../src/adapters/ai/providers/subscription.js'
import type { PriceLookup } from '../../../../src/adapters/ai/usage.js'
import { scriptedModel, translatorModel } from './mock-model.js'
import { MockLanguageModelV4 } from 'ai/test'
import { acceptsTemperature } from '../../../../src/adapters/ai/provider-info.js'
import { misDecoded } from '../../../../src/core/encoding.js'
import { garble } from '../../core/code-page-garble.js'
import { translationConfig } from '../../../support/config.js'

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}))

vi.mock('../../../../src/utils/logger.js', () => ({
  createLogger: () => loggerMocks,
}))

const translation: TranslationConfig = translationConfig({ concurrency: 2, retries: 2, failureMode: 'continue' })

function config(provider: 'google' | 'mistral' | 'anthropic' | 'openai', overrides: Record<string, unknown> = {}): AiConfig {
  return AiConfigSchema.parse({ provider, apiKey: 'not-a-real-key', review: false, ...overrides })
}

function request(values: string[] = ['Hello']): TranslateBatchRequest {
  return {
    sourceLocale: 'en',
    targetLocale: 'de',
    texts: values.map((value, index) => ({ id: `app::key${index}`, key: `key${index}`, value })),
  }
}

function output(...texts: string[]): { json: unknown } {
  return { json: { items: texts.map((text, index) => ({ id: String(index + 1), text })) } }
}

function corrections(...texts: string[]): { json: unknown } {
  return {
    json: {
      confirmedIds: [],
      corrections: texts.map((text, index) => ({ id: String(index + 1), text, reason: 'Improved' })),
    },
  }
}

function rateLimitError(options: {
  provider?: 'google' | 'mistral'
  retryAfter?: string
  daily?: boolean
  message?: string
} = {}): APICallError {
  const message = options.message ?? 'Requests rate limit exceeded'
  return new APICallError({
    message,
    url: 'https://provider.test',
    requestBodyValues: {},
    statusCode: 429,
    responseHeaders: options.retryAfter === undefined ? undefined : { 'retry-after': options.retryAfter },
    data: options.daily
      ? {
          error: {
            status: 'RESOURCE_EXHAUSTED',
            message,
            details: [{
              '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
              violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }],
            }],
          },
        }
      : options.provider === 'mistral'
        ? { message, code: 1300 }
        : { error: { message } },
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

it.each(['continue', 'abort'] as const)('stops Mistral on HTTP 402 and keeps completed batches in %s mode', async failureMode => {
  const secret = 'billing-response-secret'
  const rejected = new APICallError({ message: secret, url: 'https://provider.test', requestBodyValues: {}, statusCode: 402 })
  const model = scriptedModel([output('Erster Text'), rejected, output('Dritter Text')])
  const ai = config('mistral', { batchSize: 1 })
  const adapter = new AiAdapter(ai, translationConfig({ concurrency: 1, retries: 2, failureMode }), {
    ...resolveProvider(ai), model, reviewModel: model,
  })
  const result = await adapter.translateBatch(request(['First message', 'Second message', 'Third message']))
  expect(result).toMatchObject({
    translations: [{ id: 'app::key0', translatedValue: 'Erster Text' }],
    aborted: { reason: 'fatal', message: expect.stringContaining('HTTP 402 Payment Required') },
  })
  expect(JSON.stringify(result)).not.toContain(secret)
  expect(model.doGenerateCalls).toHaveLength(2)
})

describe('AiAdapter', () => {
  it.each(['google', 'mistral'] as const)('translates through a %s model instance', async (provider) => {
    const model = scriptedModel([output('Hallo')], { provider, modelId: 'test-model' })
    const adapter = new AiAdapter(config(provider, { model: 'test-model' }), translation, { model })

    await expect(adapter.translateBatch(request())).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Hallo' }],
      usage: { requests: 1, inputTokens: 10, outputTokens: 5 },
    })
    expect(adapter.name).toBe('ai')
    expect(adapter.capabilities).toEqual({ pluralGeneration: true, usage: true, review: true })
  })

  it('ignores unknown ids and retries missing ids', async () => {
    const model = scriptedModel([
      { json: { items: [{ id: 'unknown', text: 'Nein' }] } },
      output('Hallo'),
    ])
    const adapter = new AiAdapter(config('google'), translation, { model })

    await expect(adapter.translateBatch(request())).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Hallo' }],
    })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('retries placeholder damage then reports a verification error', async () => {
    const model = scriptedModel([output('Hallo'), output('Noch falsch'), output('Falsch')])
    const adapter = new AiAdapter(config('google'), translation, { model })

    const result = await adapter.translateBatch(request(['Hello <x id="1">name</x>']))
    expect(result.translations).toEqual([])
    expect(result.errors?.[0]).toMatchObject({ id: 'app::key0' })
    expect(result.errors?.[0]?.error).toMatch(/^verify: placeholder .* missing after 2 attempts$/)
    expect(model.doGenerateCalls).toHaveLength(3)
  })

  it('retries a translation that changes the pipe plural form count', async () => {
    const model = scriptedModel([
      output('<x id="1">count</x> odpowiedź | <x id="2">count</x> odpowiedzi | <x id="3">count</x> odpowiedzi'),
      output('<x id="1">count</x> odpowiedź | <x id="2">count</x> odpowiedzi'),
    ])
    const adapter = new AiAdapter(config('google'), translation, { model, pipePlurals: true })
    const input: TranslateBatchRequest = {
      sourceLocale: 'de',
      targetLocale: 'pl',
      texts: [{
        id: 'app::replies',
        key: 'replies',
        value: '<x id="1">count</x> Notiz | <x id="2">count</x> Notizen',
        pipePluralForms: 2,
      }],
    }

    await expect(adapter.translateBatch(input)).resolves.toMatchObject({
      translations: [{ id: 'app::replies', translatedValue: '<x id="1">count</x> odpowiedź | <x id="2">count</x> odpowiedzi' }],
    })
    expect(model.doGenerateCalls).toHaveLength(2)
    const first = JSON.stringify(model.doGenerateCalls[0]!.prompt)
    expect(first).toContain('separates the plural forms of one message')
    expect(first).toContain('\\"pipeForms\\":2')
    const retry = JSON.stringify(model.doGenerateCalls[1]!.prompt)
    expect(retry).toContain('plural forms: expected 2 forms separated by')
  })

  it('reports a pipe plural form count error after the retries', async () => {
    const wrong = output('Plik | Pliki | Plików')
    const model = scriptedModel([wrong, wrong, wrong])
    const adapter = new AiAdapter(config('google'), translation, { model, pipePlurals: true })
    const result = await adapter.translateBatch({
      sourceLocale: 'de',
      targetLocale: 'pl',
      texts: [{ id: 'app::comments', key: 'comments', value: 'Gabel | Gabeln', pipePluralForms: 2 }],
    })

    expect(result.translations).toEqual([])
    expect(result.errors?.[0]?.error).toBe('verify: plural forms: expected 2 forms separated by " | ", got 3 after 2 attempts')
  })

  it('retries a translation with a vue-i18n literal the source does not have', async () => {
    const model = scriptedModel([
      output("{'{'}count{'}'} den | {'{'}count{'}'} dny"),
      output('den | dny'),
    ])
    const adapter = new AiAdapter(config('google'), translation, { model, pipePlurals: true, protectVueI18nSyntax: true })

    await expect(adapter.translateBatch({
      sourceLocale: 'de',
      targetLocale: 'cs',
      texts: [{ id: 'app::days', key: 'days', value: 'Rad | Räder', pipePluralForms: 2 }],
    })).resolves.toMatchObject({ translations: [{ id: 'app::days', translatedValue: 'den | dny' }] })
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain("literal {'{'} extra")
  })

  it.each([
    { name: 'mis-decoded characters it cannot repair', source: 'The café', wrong: 'Das Caf\uFFFD', right: 'Das Café', problem: 'encoding: mis-decoded characters' },
    { name: 'letters of a foreign script', source: 'Pear', wrong: 'Birne 梨', right: 'Birne', problem: 'script: letters of a script de does not use (梨)' },
  ])('retries a translation with $name', async ({ source, wrong, right, problem }) => {
    const model = scriptedModel([output(wrong), output(right)])
    const adapter = new AiAdapter(config('google'), translation, { model })

    await expect(adapter.translateBatch(request([source]))).resolves.toMatchObject({ translations: [{ id: 'app::key0', translatedValue: right }] })
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain(problem)
  })

  it('repairs mis-decoded characters without a retry and keeps the placeholders', async () => {
    const broken = (text: string) => garble(text, 'windows-1250')
    const model = scriptedModel([output(`<x id="1">count</x> ${broken('ouvrages empruntés')} à la ${broken('bibliothèque')}`)])
    const adapter = new AiAdapter(config('google'), translation, { model })

    const result = await adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'fr', texts: [{ id: 'app::loans', key: 'loans', value: '<x id="1">count</x> books borrowed from the library' }] })

    expect(result.translations).toEqual([{ id: 'app::loans', translatedValue: '<x id="1">count</x> ouvrages empruntés à la bibliothèque' }])
    expect(result.repairedEncoding).toBe(1)
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('retries a repairable answer that fails another check', async () => {
    const broken = garble('ouvrages empruntés', 'windows-1250')
    const model = scriptedModel([output(broken), output('<x id="1">count</x> ouvrages empruntés')])
    const adapter = new AiAdapter(config('google'), translation, { model })

    const result = await adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'fr', texts: [{ id: 'app::loans', key: 'loans', value: '<x id="1">count</x> borrowed books' }] })

    expect(result.translations).toEqual([{ id: 'app::loans', translatedValue: '<x id="1">count</x> ouvrages empruntés' }])
    expect(result.repairedEncoding).toBeUndefined()
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('retries an answer with a stray double quote and writes it with the quotes check off', async () => {
    const model = scriptedModel([output('Ouvrages empruntés"'), output('Ouvrages empruntés')])
    const adapter = new AiAdapter(config('google'), translation, { model })
    await expect(adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'fr', texts: [{ id: 'app::return', key: 'return', value: 'Borrowed books' }] }))
      .resolves.toMatchObject({ translations: [{ id: 'app::return', translatedValue: 'Ouvrages empruntés' }] })
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain('quotes: ends with')

    const off = new AiAdapter(config('google'), translation, { model: scriptedModel([output('Ouvrages empruntés"')]), qa: { severity: { quotes: 'off' } } })
    await expect(off.translateBatch({ sourceLocale: 'en', targetLocale: 'fr', texts: [{ id: 'app::return', key: 'return', value: 'Borrowed books' }] }))
      .resolves.toMatchObject({ translations: [{ id: 'app::return', translatedValue: 'Ouvrages empruntés"' }] })
  })

  it('repairs each mis-decoded item of an answer whose items are clean, broken or mixed', async () => {
    const broken = (text: string) => garble(text, 'windows-1250')
    const model = scriptedModel([output('Ouvrages empruntés', broken('Bibliothèque réouverte'), `Prêts ${broken('prolongés')} à la bibliothèque`)])
    const adapter = new AiAdapter(config('google'), translation, { model })

    const result = await adapter.translateBatch({ ...request(['Borrowed books', 'Library reopened', 'Loans extended at the library']), targetLocale: 'fr' })

    expect(result.translations.map(item => item.translatedValue)).toEqual(['Ouvrages empruntés', 'Bibliothèque réouverte', 'Prêts prolongés à la bibliothèque'])
    expect(result.repairedEncoding).toBe(2)
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('strips zero-width spaces without a retry and retries a joiner in a Latin locale', async () => {
    const model = scriptedModel([output('Ouvrages\u200B empruntés', 'Bibliothèque\u200C'), { json: { items: [{ id: '2', text: 'Bibliothèque' }] } }])
    const adapter = new AiAdapter(config('google'), translation, { model })

    const result = await adapter.translateBatch({ ...request(['Borrowed books', 'Library']), targetLocale: 'fr' })

    expect(result.translations.map(item => item.translatedValue)).toEqual(['Ouvrages empruntés', 'Bibliothèque'])
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain('invisible: invisible characters U+200C')
  })

  it('fails a value that keeps foreign-script letters after the retries, and accepts a mixed word or an allowed letter', async () => {
    const wrong = output('Hruška 梨')
    const failing = new AiAdapter(config('google'), translation, { model: scriptedModel([wrong, wrong, wrong]) })
    const failed = await failing.translateBatch({ sourceLocale: 'en', targetLocale: 'cs', texts: [{ id: 'app::pear', key: 'pear', value: 'Pear' }] })
    expect(failed.translations).toEqual([])
    expect(failed.errors?.[0]?.error).toBe('verify: script: letters of a script cs does not use (梨); write the text in the script of cs after 2 attempts')

    const mixed = new AiAdapter(config('google'), translation, { model: scriptedModel([output('Сундук ЛxМxН')]) })
    await expect(mixed.translateBatch({ sourceLocale: 'en', targetLocale: 'ru', texts: [{ id: 'app::chest', key: 'chest', value: 'Chest' }] }))
      .resolves.toMatchObject({ translations: [{ id: 'app::chest', translatedValue: 'Сундук ЛxМxН' }] })

    const allowed = new AiAdapter(config('google'), translation, { model: scriptedModel([output('Dachwinkel α')]), qa: { script: { allow: { de: ['α'] } } } })
    await expect(allowed.translateBatch({ sourceLocale: 'en', targetLocale: 'de', texts: [{ id: 'app::angle', key: 'angle', value: 'Roof angle' }] }))
      .resolves.toMatchObject({ translations: [{ id: 'app::angle', translatedValue: 'Dachwinkel α' }] })

    const off = new AiAdapter(config('google'), translation, { model: scriptedModel([output('Das CafĂŠ')]), qa: { severity: { encoding: 'off' } } })
    await expect(off.translateBatch({ sourceLocale: 'en', targetLocale: 'de', texts: [{ id: 'app::cafe', key: 'cafe', value: 'The café' }] }))
      .resolves.toMatchObject({ translations: [{ id: 'app::cafe', translatedValue: 'Das CafĂŠ' }] })
  })

  it('retries a certain own-script finding and writes an uncertain one, which qa reports', async () => {
    const certain = scriptedModel([output('Р”Р°Р№ РµРјСѓ'), output('Дай ему')])
    const retried = new AiAdapter(config('google'), translation, { model: certain })
    await expect(retried.translateBatch({ sourceLocale: 'en', targetLocale: 'ru', texts: [{ id: 'app::give', key: 'give', value: 'Give' }] }))
      .resolves.toMatchObject({ translations: [{ id: 'app::give', translatedValue: 'Дай ему' }] })
    expect(certain.doGenerateCalls).toHaveLength(2)

    const uncertain = scriptedModel([output('ЗАМІРІРІ')])
    const written = new AiAdapter(config('google'), translation, { model: uncertain })
    await expect(written.translateBatch({ sourceLocale: 'en', targetLocale: 'uk', texts: [{ id: 'app::label', key: 'label', value: 'LABEL' }] }))
      .resolves.toMatchObject({ translations: [{ id: 'app::label', translatedValue: 'ЗАМІРІРІ' }] })
    expect(uncertain.doGenerateCalls).toHaveLength(1)
    expect(misDecoded('ЗАМІРІРІ', 'uk')).toBe('РІ')
  })

  it('sends a term note only with the translate and review requests of batches that contain the term', async () => {
    const termNotes = { Mouse: 'the pointing device, never the animal' }
    const model = scriptedModel([output('Bewege die Maus'), output('Baum pflanzen')])
    const reviewModel = scriptedModel([{ json: { corrections: [], confirmedIds: ['1'] } }, { json: { corrections: [], confirmedIds: ['1'] } }])
    const adapter = new AiAdapter(config('google', { termNotes, batchSize: 1, review: true, reviewModel: 'gemini-2.5-pro' }), translation, { model, reviewModel })

    await expect(adapter.translateBatch(request(['Move the mouse', 'Plant a tree']))).resolves.toMatchObject({
      translations: [{ translatedValue: 'Bewege die Maus' }, { translatedValue: 'Baum pflanzen' }],
    })
    const prompts = (calls: ReadonlyArray<{ prompt: unknown }>): string[] => calls.map(call => JSON.stringify(call.prompt))
    for (const calls of [prompts(model.doGenerateCalls), prompts(reviewModel.doGenerateCalls)]) {
      expect(calls).toHaveLength(2)
      expect(calls.filter(prompt => prompt.includes('the pointing device, never the animal'))).toHaveLength(1)
      expect(calls.find(prompt => prompt.includes('Plant a tree'))).not.toContain('noteRule')
    }
  })

  it('drops a review correction with letters of a foreign script', async () => {
    const model = scriptedModel([output('Birne')])
    const reviewModel = scriptedModel([corrections('Birne 梨')])
    const adapter = new AiAdapter(config('google', { review: true, reviewModel: 'gemini-2.5-pro' }), translation, { model, reviewModel })

    await expect(adapter.translateBatch(request(['Pear']))).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Birne' }],
    })
    expect(loggerMocks.debug).toHaveBeenCalledWith(expect.stringContaining('script: letters of a script de does not use (梨)'))
  })

  it('accepts a vue-i18n literal in plain text without syntax protection', async () => {
    const model = scriptedModel([output("{'{'}count{'}'} den")])
    const adapter = new AiAdapter(config('google'), translation, { model })

    await expect(adapter.translateBatch({
      sourceLocale: 'de',
      targetLocale: 'cs',
      texts: [{ id: 'app::day', key: 'day', value: 'Tag' }],
    })).resolves.toMatchObject({ translations: [{ id: 'app::day', translatedValue: "{'{'}count{'}'} den" }] })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('asks for the target plural categories with pipePluralCategories', async () => {
    const forms = (...texts: Array<[string, string]>) => ({ json: { items: [{ id: '1', text: '', forms: texts.map(([category, text]) => ({ category, text })) }] } })
    const model = scriptedModel([
      forms(['one', 'Plik'], ['few', 'Pliki']),
      forms(['many', 'Plików'], ['one', 'Plik'], ['few', 'Pliki']),
    ])
    const adapter = new AiAdapter(config('google'), translation, { model, pipePlurals: true, pipePluralCategories: true })

    await expect(adapter.translateBatch({
      sourceLocale: 'de',
      targetLocale: 'pl',
      texts: [{ id: 'app::comments', key: 'comments', value: 'Gabel | Gabeln', pipePluralForms: 3, pipePluralCategories: ['one', 'few', 'many'] }],
    })).resolves.toMatchObject({ translations: [{ id: 'app::comments', translatedValue: 'Plik | Pliki | Plików' }] })
    const first = JSON.stringify(model.doGenerateCalls[0]!.prompt)
    expect(first).toContain('for each listed plural category of the target language')
    expect(first).toContain('\\"pipeCategories\\":\\"one | few | many\\"')
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain('category many missing')
  })

  it('repairs tag names locally and fans out duplicates', async () => {
    const model = scriptedModel([output('Hallo <x id="1">Name</x>')])
    const adapter = new AiAdapter(config('google'), translation, { model })
    const input = request(['Hello <x id="1">name</x>', 'Hello <x id="1">name</x>'])

    await expect(adapter.translateBatch(input)).resolves.toMatchObject({
      translations: [
        { id: 'app::key0', translatedValue: 'Hallo <x id="1">name</x>' },
        { id: 'app::key1', translatedValue: 'Hallo <x id="1">name</x>' },
      ],
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('resends invalid JSON once and then splits the batch', async () => {
    const model = scriptedModel([
      { json: 'invalid' },
      { json: 'still invalid' },
      { json: { items: [{ id: '1', text: 'Eins' }] } },
      { json: { items: [{ id: '2', text: 'Zwei' }] } },
    ])
    const adapter = new AiAdapter(config('google', { batchSize: 10 }), translation, { model })

    const result = await adapter.translateBatch(request(['One', 'Two']))
    expect(result.translations).toHaveLength(2)
    expect(result.usage).toMatchObject({ requests: 4, inputTokens: 40, outputTokens: 20 })
    expect(model.doGenerateCalls).toHaveLength(4)
    const secondPrompt = model.doGenerateCalls[1]!.prompt
    expect(JSON.stringify(secondPrompt)).toContain('previous answer was not valid JSON')
  })

  it('stops splitting when both halves of a batch keep returning invalid output', async () => {
    let calls = 0
    const model = new MockLanguageModelV4({ doGenerate: async () => {
      calls++
      return { content: [{ type: 'text', text: '"invalid"' }], finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] }
    } })
    const adapter = new AiAdapter(config('google', { batchSize: 16, rateLimit: { rpm: 100_000, tpm: 100_000_000 } }), translation, { model })

    const result = await adapter.translateBatch(request(Array.from({ length: 16 }, (_, index) => `Item ${index}`)))
    expect(result.errors).toHaveLength(16)
    expect(result.errors?.[0]?.error).toContain('invalid structured output')
    expect(calls).toBe(6)
  })

  it('does not retry items alone when most of a retry request fails verification the same way again', async () => {
    const values = Array.from({ length: 10 }, (_, index) => `Open <x id="1">item ${index}</x>`)
    const broken = output(...values.map((_, index) => `Öffnen ${index}`))
    const model = scriptedModel([broken, broken])
    const adapter = new AiAdapter(config('google', { batchSize: 10, rateLimit: { rpm: 100_000, tpm: 100_000_000 } }), { ...translation, retries: 3 }, { model })

    const result = await adapter.translateBatch(request(values))
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(result.errors).toHaveLength(10)
    expect(result.errors?.[0]?.error).toMatch(/^verify: placeholder .* missing .*most items of the request failed the same way/)
  })

  it('splits immediately on a length finish reason', async () => {
    const model = scriptedModel([
      { json: { items: [] }, finishReason: 'length' },
      { json: { items: [{ id: '1', text: 'Eins' }] } },
      { json: { items: [{ id: '2', text: 'Zwei' }] } },
    ])
    const adapter = new AiAdapter(config('google'), translation, { model })

    expect((await adapter.translateBatch(request(['One', 'Two']))).translations).toHaveLength(2)
    expect(model.doGenerateCalls).toHaveLength(3)
  })

  it('passes clamped reasoning and provider options', async () => {
    const model = scriptedModel([output('Hallo')])
    const adapter = new AiAdapter(
      config('mistral', { reasoning: 'medium', model: 'mistral-small-latest' }),
      translation,
      { model },
    )
    await adapter.translateBatch(request())

    expect(model.doGenerateCalls[0]).toMatchObject({
      reasoning: 'medium',
      providerOptions: { mistral: { strictJsonSchema: true } },
    })
    expect(model.doGenerateCalls[0]!.providerOptions?.mistral?.promptCacheKey).toEqual(expect.any(String))
  })

  it('builds instructions and prompt cache keys per locale for per-locale custom instructions', async () => {
    const model = scriptedModel([output('Witaj'), output('Hola'), output('Witaj')])
    const adapter = new AiAdapter(config('mistral', {
      customInstructions: { '*': ['Global rule.'], pl: ['Polish rule.'] },
    }), translation, { model })
    await adapter.translateBatch({ ...request(), targetLocale: 'pl' })
    await adapter.translateBatch({ ...request(), targetLocale: 'es' })
    await adapter.translateBatch({ ...request(['Hello again']), targetLocale: 'pl' })

    const system = model.doGenerateCalls.map(call => call.prompt.find(message => message.role === 'system')?.content)
    const keys = model.doGenerateCalls.map(call => call.providerOptions?.mistral?.promptCacheKey)
    expect(system[0]).toContain('Global rule.\nPolish rule.')
    expect(system[1]).toContain('Global rule.')
    expect(system[1]).not.toContain('Polish rule.')
    expect(system[2]).toBe(system[0])
    expect(keys[0]).not.toBe(keys[1])
    expect(keys[2]).toBe(keys[0])
  })

  it('raises reasoning to the model minimum', async () => {
    const model = scriptedModel([output('Hallo')])
    const adapter = new AiAdapter(
      config('google', { reasoning: 'none', model: 'gemini-2.5-pro' }),
      translation,
      { model },
    )
    await adapter.translateBatch(request())
    expect(model.doGenerateCalls[0]!.reasoning).toBe('low')
  })

  it('applies review-model corrections with clamped review reasoning', async () => {
    const model = scriptedModel([output('Sichern')], { modelId: 'translation-dated' })
    const reviewModel = scriptedModel([corrections('Speichern')], { modelId: 'review-dated' })
    const adapter = new AiAdapter(config('google', {
      review: true,
      reviewModel: 'gemini-2.5-pro',
      reviewReasoning: 'none',
    }), translation, { model, reviewModel })

    await expect(adapter.translateBatch(request())).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Speichern' }],
      usage: { requests: 2, inputTokens: 20, outputTokens: 10, model: 'multiple' },
    })
    expect(reviewModel.doGenerateCalls[0]).toMatchObject({
      reasoning: 'low',
      maxOutputTokens: undefined,
    })
    expect(JSON.stringify(reviewModel.doGenerateCalls[0]!.prompt)).toContain('\\"translation\\":\\"Sichern\\"')
    expect(loggerMocks.debug).toHaveBeenCalledWith('Review request en → de: 1 item(s)')
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.stringMatching(/^Review response en → de: 1 correction\(s\), \d+ms$/),
    )
    const logs = loggerMocks.debug.mock.calls.flat().join('\n')
    expect(logs).not.toContain('not-a-real-key')
    expect(logs).not.toContain('Sichern')
  })

  it.each([
    ['en', 'The request must arrive by 09:15 at the latest. At 09:15 it is already too late.', true],
    ['ja', 'リクエストは09:15までに届く必要があります。09:15では遅すぎます。', true],
    ['pl', 'Zgłoszenie musi dotrzeć przed godziną 09:15. O 09:15 jest już za późno.', false],
  ] as const)('checks confirmed %s cutoff against the source', async (targetLocale, translated, conflict) => {
    const model = scriptedModel([output(translated)])
    const source = 'Die Anfrage muss vor 09:15 Uhr eintreffen. Um 09:15 Uhr ist es zu spät.'
    const plan = readingPlan([{ item: { id: '1', key: 'key0', value: source }, translation: translated }], 'de', targetLocale, 'test', false)!
    const reference = plan.references[0]!
    const reading = { endpoint: '09:15', actor: 'none', scope: 'none', effect: 'none', condition: 'none', modality: 'required' }
    const reviewModel = scriptedModel([
      { json: { checks: [{ id: '1', reason: 'deadline', example: 'Exactly at 09:15 is allowed.', sourceTrue: false, translationTrue: false }], corrections: [], confirmedIds: ['1'] } },
      { json: { readings: [reference.source, reference.original].map(id => ({ ...reading, id, boundary: 'exclusive-end' })) } },
    ])
    const adapter = new AiAdapter(config('google', { review: true, reviewMeaning: true }), translation, { model, reviewModel })
    const input = request([source])
    const result = await adapter.translateBatch({ ...input, sourceLocale: 'de', targetLocale })
    expect(result.translations).toEqual(conflict ? [] : [{ id: 'app::key0', translatedValue: translated }])
    expect(result.unresolvedMeaning).toEqual(conflict ? [{ id: 'app::key0', reason: 'deadline' }] : undefined)
  })

  it.each([true, 'flagged'] as const)('preserves standard translation review for a cutoff with review %s', async (review) => {
    const translated = 'The request must arrive by 09:15 at the latest. At 09:15 it is already too late.'
    const model = scriptedModel([output(translated)])
    const reviewModel = scriptedModel([{ json: { confirmedIds: ['1'], corrections: [] } }])
    const adapter = new AiAdapter(config('google', { review }), translation, { model, reviewModel })
    const input = request(['Die Anfrage muss vor 09:15 Uhr eintreffen. Um 09:15 Uhr ist es zu spät.'])
    const result = await adapter.translateBatch({ ...input, sourceLocale: 'de', targetLocale: 'en' })
    expect(result.translations).toEqual([{ id: 'app::key0', translatedValue: translated }])
    expect(result.unresolvedMeaning).toBeUndefined()
    expect(reviewModel.doGenerateCalls).toHaveLength(review === true ? 1 : 0)
  })

  it('uses one standard review for a sensitive item unless meaning checks are enabled', async () => {
    const input = { sourceLocale: 'en', targetLocale: 'de', texts: [{ id: 'time', key: 'time', value: 'Arrive before 09:15.', translation: 'Vor 09:15 eintreffen.', flags: [] }] }
    const reviewModel = scriptedModel([{ json: { confirmedIds: ['1'], corrections: [] } }])
    const adapter = new AiAdapter(config('google'), translation, { model: scriptedModel([]), reviewModel })
    expect((await adapter.estimateReview(input)).requests).toBe(1)
    expect(await adapter.review(input)).toMatchObject({ confirmedIds: ['time'], usage: { requests: 1 } })
    expect(JSON.stringify(reviewModel.doGenerateCalls)).not.toContain('checkMeaning')
  })

  it('estimates and bills an independent standalone review and rejects a stronger obligation', async () => {
    const source = 'Sie können eine Telefonnummer angeben.'
    const original = '電話番号は任意で入力できます。'
    const proposal = '電話番号を入力する必要があります。'
    const row = { item: { id: '1', key: 'phone', value: source }, translation: original, proposal }
    const { source: from, original: to, proposal: edited } = readingPlan([row], 'de', 'ja', 'test', true)!.references[0]!
    const reviewModel = scriptedModel([
      { json: { checks: [{ id: '1', reason: 'obligation', example: 'Can omit', sourceTrue: false, translationTrue: true }], confirmedIds: [], corrections: [{ id: '1', text: proposal, reason: 'Make mandatory' }] } },
      { json: { readings: [from, to, edited].map(id => ({ id, endpoint: '', actor: 'none', scope: 'none', effect: 'none', condition: 'none', modality: id === edited ? 'required' : 'optional', boundary: 'none' })) } },
    ])
    const adapter = new AiAdapter(config('google', { reviewMeaning: true }), translation, { model: scriptedModel([]), reviewModel })
    const input = { sourceLocale: 'de', targetLocale: 'ja', texts: [{ id: 'phone', key: 'phone', value: source, translation: original, flags: [] }] }
    expect((await adapter.estimateReview(input)).requests).toBe(2)
    expect(await adapter.review(input)).toMatchObject({ corrections: [], confirmedIds: ['phone'], usage: { requests: 2 } })
    expect(reviewModel.doGenerateCalls).toHaveLength(2)
  })

  it('honors unresolved model decisions, including deduplicated members', async () => {
    const model = scriptedModel([output('Nur die Person mit Zugriff darf die Datei löschen.')])
    const reviewModel = scriptedModel([{ json: { corrections: [], confirmedIds: [], unresolved: [{ id: '1', reason: 'permission' }] } }])
    const adapter = new AiAdapter(config('google', { review: true, reviewMeaning: true }), translation, { model, reviewModel })
    const input = request(['Only the owner may delete the file.', 'Only the owner may delete the file.'])
    const result = await adapter.translateBatch(input)
    expect(result.translations).toEqual([])
    expect(result.unresolvedMeaning?.map(item => item.id)).toEqual(input.texts.map(text => text.id))
  })

  it('drops a review correction that echoes the source', async () => {
    const model = scriptedModel([output('Kranliste sichern')])
    const reviewModel = scriptedModel([corrections('Save crane list')])
    const adapter = new AiAdapter(config('google', { review: true }), translation, { model, reviewModel })

    await expect(adapter.translateBatch(request(['Save crane list']))).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Kranliste sichern' }],
    })
    expect(loggerMocks.debug).toHaveBeenCalledWith(expect.stringContaining('dropped review correction for 1'))
  })

  it('numbers review batches against the batch count after rechunking', async () => {
    const model = translatorModel(items => items.length > 10
      ? items
      : items.map(item => ({ id: item.id, text: [...item.text].reverse().join('') })))
    const reviewModel = scriptedModel([])
    const adapter = new AiAdapter(config('google', { review: true, batchSize: 40, rateLimit: { rpm: 100_000, tpm: 100_000_000 } }), { ...translation, concurrency: 1 }, { model, reviewModel })

    const result = await adapter.translateBatch(request(Array.from({ length: 160 }, (_, index) => `Crane number ${index} order`)))
    expect(result.batchSizeChanges).toEqual([{ afterBatch: 2, from: 40, to: 20 }, { afterBatch: 4, from: 20, to: 10 }])
    const skipped = loggerMocks.warn.mock.calls.flat().filter(message => String(message).includes('review skipped'))
    expect(skipped.map(message => String(message).match(/batch (\d+\/\d+)/)?.[1])).toEqual(['1/4', '2/4', '3/6', '4/6', '5/8', '6/8', '7/8', '8/8'])
  })

  it('does not accept an echo that also drops a placeholder', async () => {
    const echoWithoutPlaceholder = output('Kran bestellen')
    const model = scriptedModel([echoWithoutPlaceholder, echoWithoutPlaceholder, echoWithoutPlaceholder])
    const adapter = new AiAdapter(config('google'), translation, { model })

    const result = await adapter.translateBatch({
      sourceLocale: 'de',
      targetLocale: 'es',
      texts: [{ id: 'app::order', key: 'order', value: 'Kran <x id="1">count</x> bestellen' }],
    })
    expect(result.translations).toEqual([])
    expect(result.acceptedEchoes).toBeUndefined()
    expect(result.errors?.[0]?.error).toMatch(/^verify: placeholder <x id="1">count<\/x> missing; echo: .* after 2 attempts$/)
  })

  it('accepts an echo allowed for the target locale only', async () => {
    const qa = { unchangedAllowlist: { '*': ['IBAN'], pl: ['Kran'] } }
    const texts = [{ id: 'app::crane', key: 'crane', value: 'Kran' }]
    const plModel = scriptedModel([output('Kran')])
    const pl = await new AiAdapter(config('google'), translation, { model: plModel, qa }).translateBatch({ sourceLocale: 'de', targetLocale: 'pl', texts })
    expect(pl.translations).toEqual([{ id: 'app::crane', translatedValue: 'Kran' }])
    expect(plModel.doGenerateCalls).toHaveLength(1)

    const esModel = scriptedModel([output('Kran'), output('Grúa')])
    const es = await new AiAdapter(config('google'), translation, { model: esModel, qa }).translateBatch({ sourceLocale: 'de', targetLocale: 'es', texts })
    expect(es.translations).toEqual([{ id: 'app::crane', translatedValue: 'Grúa' }])
    expect(esModel.doGenerateCalls).toHaveLength(2)
  })

  it('lists the ids of accepted echoes', async () => {
    const model = scriptedModel([output('Diesel', 'Levantar horquilla'), output('Diesel')])
    const adapter = new AiAdapter(config('google', { batchSize: 10 }), translation, { model })

    const result = await adapter.translateBatch({
      sourceLocale: 'de',
      targetLocale: 'es',
      texts: [
        { id: 'app::fuel', key: 'fuel', value: 'Diesel' },
        { id: 'app::lift', key: 'lift', value: 'Gabel heben' },
      ],
    })
    expect(result).toMatchObject({ acceptedEchoes: 1, acceptedEchoIds: ['app::fuel'] })
    expect(result.translations).toContainEqual({ id: 'app::lift', translatedValue: 'Levantar horquilla' })
  })

  it('reviews canonical duplicates once and fans corrections out', async () => {
    const model = scriptedModel([output('Hallo')])
    const reviewModel = scriptedModel([corrections('Guten Tag')])
    const adapter = new AiAdapter(config('google', { review: true }), translation, { model, reviewModel })

    await expect(adapter.translateBatch(request(['Hello', 'Hello']))).resolves.toMatchObject({
      translations: [
        { id: 'app::key0', translatedValue: 'Guten Tag' },
        { id: 'app::key1', translatedValue: 'Guten Tag' },
      ],
      usage: { requests: 2 },
    })
    const prompt = JSON.stringify(reviewModel.doGenerateCalls[0]!.prompt)
    expect(prompt.match(/\\"source\\":\\"Hello\\"/g)).toHaveLength(1)
  })

  it('skips a review after retried 5xx failures', async () => {
    vi.useFakeTimers()
    const unavailable = () => new APICallError({
      message: 'unavailable', url: 'https://provider.test', requestBodyValues: {}, statusCode: 503,
    })
    const model = scriptedModel([output('Hallo')])
    const reviewModel = scriptedModel([unavailable(), unavailable(), unavailable()])
    const adapter = new AiAdapter(config('google', { review: true }), translation, { model, reviewModel })
    const pending = adapter.translateBatch(request())
    await vi.runAllTimersAsync()

    await expect(pending).resolves.toMatchObject({
      translations: [{ translatedValue: 'Hallo' }],
      usage: { requests: 4, inputTokens: null, outputTokens: null },
    })
    expect(reviewModel.doGenerateCalls).toHaveLength(3)
    expect(loggerMocks.warn).toHaveBeenCalledWith('de: review skipped for batch 1/1 (unavailable)')
  })

  const notFound = () => new APICallError({ message: 'model not found', url: 'https://provider.test', requestBodyValues: {}, statusCode: 404 })
  const typoReview = (review: true | 'flagged') => {
    const reviewModel = scriptedModel([notFound(), notFound()])
    const model = scriptedModel([output('Hallo'), output('Welt')])
    const adapter = new AiAdapter(config('google', { review, reviewModel: 'typo-model', batchSize: 1 }), { ...translation, concurrency: 1 }, {
      model, reviewModel, qa: { severity: { capitalization: 'warning' } },
    })
    return { adapter, reviewModel, model }
  }

  it('keeps the reviewed batch\'s paid translations, leaves later batches unsent and stops fatal (review: true)', async () => {
    const { adapter, reviewModel, model } = typoReview(true)
    const result = await adapter.translateBatch(request(['Hello', 'World']))
    expect(result.translations.map(item => item.translatedValue)).toEqual(['Hallo'])
    expect(result.errors).toBeUndefined()
    expect(result.aborted).toMatchObject({ reason: 'fatal', message: expect.stringContaining('google: review model "typo-model" not found') })
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(reviewModel.doGenerateCalls).toHaveLength(1)
    expect(loggerMocks.warn).not.toHaveBeenCalledWith(expect.stringContaining('review skipped'))
  })

  it('keeps the paid translations and stops fatal once when the flagged review model is not found', async () => {
    const { adapter, reviewModel } = typoReview('flagged')
    const result = await adapter.translateBatch(request(['settings page', 'other page']))
    expect(result.translations.map(item => item.translatedValue)).toEqual(['Hallo', 'Welt'])
    expect(result.aborted).toMatchObject({ reason: 'fatal', message: expect.stringContaining('google: review model "typo-model" not found'), notReviewed: 2 })
    expect(reviewModel.doGenerateCalls).toHaveLength(1)
    expect(loggerMocks.warn).not.toHaveBeenCalledWith(expect.stringContaining('review skipped'))
  })

  it('fails a review run once on a rejected API key', async () => {
    const unauthorized = () => new APICallError({ message: 'invalid key', url: 'https://provider.test', requestBodyValues: {}, statusCode: 401 })
    const reviewModel = scriptedModel([unauthorized(), unauthorized()])
    const adapter = new AiAdapter(config('google', { batchSize: 1 }), { ...translation, concurrency: 1 }, { model: scriptedModel([]), reviewModel })

    await expect(adapter.review({
      sourceLocale: 'en', targetLocale: 'de',
      texts: ['Hello', 'World'].map((value, index) => ({ id: `app::key${index}`, key: `key${index}`, value, translation: value, flags: [] })),
    })).rejects.toThrow('Provider rejected API key')
    expect(reviewModel.doGenerateCalls).toHaveLength(1)
  })

  it('stops after a review budget check and keeps first-pass translations', async () => {
    const fixedPrice = ({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }) =>
      inputTokens + outputTokens === 0 ? 0 : 0.6
    const model = scriptedModel([output('Hallo')])
    const reviewModel = scriptedModel([corrections('Guten Tag')])
    const adapter = new AiAdapter(config('google', { review: true }), translation, {
      model, reviewModel, priceLookup: fixedPrice,
    })

    await expect(adapter.translateBatch({
      ...request(), budget: { maxCostUsd: 1.1, spentUsd: 0 },
    })).resolves.toMatchObject({
      translations: [{ translatedValue: 'Hallo' }],
      usage: { requests: 1 },
      aborted: { reason: 'budget' },
    })
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
  })

  it('does not send a review request when review is disabled', async () => {
    const model = scriptedModel([output('Hallo')])
    const reviewModel = scriptedModel([corrections('Unused')])
    const adapter = new AiAdapter(config('google', { review: false }), translation, { model, reviewModel })

    await adapter.translateBatch(request())
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
    expect(loggerMocks.debug).not.toHaveBeenCalledWith(expect.stringMatching(/^Review (?:request|response)/))
  })

  it('review flagged: only items flagged by the qa checks are reviewed, in one request across batches', async () => {
    const model = scriptedModel([
      output('Faktura öffnen', 'Speichern'),
      output('Bestellung stornieren', 'einstellungen für <x id="1">name</x>'),
    ])
    const reviewModel = scriptedModel([corrections('Rechnung öffnen', 'Einstellungen')])
    const adapter = new AiAdapter(config('google', {
      review: 'flagged',
      batchSize: 2,
      glossary: { de: { invoice: 'Rechnung' } },
    }), translation, { model, reviewModel })

    const result = await adapter.translateBatch(request(['Open invoice', 'Save', 'Cancel order', 'Settings for <x id="1">name</x>']))
    expect(result.translations).toEqual([
      { id: 'app::key0', translatedValue: 'Rechnung öffnen' },
      { id: 'app::key1', translatedValue: 'Speichern' },
      { id: 'app::key2', translatedValue: 'Bestellung stornieren' },
      // the correction drops the placeholder, fails verification, and the first-pass translation stays
      { id: 'app::key3', translatedValue: 'einstellungen für <x id="1">name</x>' },
    ])
    expect(result.usage).toMatchObject({ requests: 3 })
    expect(reviewModel.doGenerateCalls).toHaveLength(1)
    const prompt = JSON.stringify(reviewModel.doGenerateCalls[0]!.prompt)
    expect(prompt).toContain('Open invoice')
    expect(prompt).toContain('\\"flags\\":[\\"glossary: ')
    expect(prompt).toContain('\\"flags\\":[\\"capitalization: starts with lower case, the source with upper case\\"]')
    expect(prompt).toContain('automatic checks')
    expect(prompt).not.toContain('Cancel order')
    expect(prompt).not.toContain('\\"source\\":\\"Save\\"')
    expect(loggerMocks.info).toHaveBeenCalledWith('de: review flagged 2 of 4 item(s), 1 review request(s)')
    expect(result.reviewFlagged).toEqual({ flagged: 2, total: 4 })
  })

  it.each([true, false])('honors output syntax for inline review of $t() text (Vue=%s)', async protectVueI18nSyntax => {
    const value = '$t(Invoice)'
    const model = scriptedModel([output(value)])
    const reviewModel = scriptedModel([{ json: { confirmedIds: ['1'], corrections: [] } }])
    const adapter = new AiAdapter(config('google', { review: 'flagged' }), translation, { model, reviewModel, protectVueI18nSyntax })
    const result = await adapter.translateBatch(request([value]))
    expect(result.reviewFlagged).toEqual({ flagged: protectVueI18nSyntax ? 1 : 0, total: 1 })
    expect(reviewModel.doGenerateCalls).toHaveLength(protectVueI18nSyntax ? 1 : 0)
  })

  it('review flagged: a shorter glossary key inside a longer key does not flag', async () => {
    const model = scriptedModel([output('Ampel prüfen', 'Lampe einschalten')])
    const reviewModel = scriptedModel([corrections('Licht einschalten')])
    const adapter = new AiAdapter(config('google', {
      review: 'flagged',
      glossary: { de: { light: 'Licht', 'traffic light': 'Ampel' } },
    }), translation, { model, reviewModel })

    const result = await adapter.translateBatch(request(['Check the traffic light', 'Turn on the light']))
    expect(result.reviewFlagged).toEqual({ flagged: 1, total: 2 })
    const prompt = JSON.stringify(reviewModel.doGenerateCalls[0]!.prompt)
    expect(prompt).toContain('Turn on the light')
    expect(prompt).toContain('\\"glossary\\":{\\"light\\":\\"Licht\\"}')
    expect(prompt).not.toContain('Check the traffic light')
    expect(result.translations).toEqual([
      { id: 'app::key0', translatedValue: 'Ampel prüfen' },
      { id: 'app::key1', translatedValue: 'Licht einschalten' },
    ])
  })

  it('review flagged: sends no review request when nothing is flagged or the check is off', async () => {
    const model = scriptedModel([output('Speichern', 'einstellungsseite')])
    const reviewModel = scriptedModel([corrections('Unused')])
    const adapter = new AiAdapter(config('google', { review: 'flagged' }), translation, {
      model, reviewModel, qa: { severity: { capitalization: 'off' } },
    })

    await expect(adapter.translateBatch(request(['Save', 'Settings page']))).resolves.toMatchObject({
      translations: [{ translatedValue: 'Speichern' }, { translatedValue: 'einstellungsseite' }],
      usage: { requests: 1 },
    })
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
    expect(loggerMocks.info).toHaveBeenCalledWith('de: review flagged 0 of 2 item(s), 0 review request(s)')
  })

  it('withholds a permission decision when the budget stops before its review', async () => {
    const reviewModel = scriptedModel([])
    const adapter = new AiAdapter(config('google', { review: true, reviewMeaning: true }), translation, {
      model: scriptedModel([output('Alle Gäste dürfen die Datei löschen.')]), reviewModel,
      priceLookup: ({ inputTokens, outputTokens }) => inputTokens + outputTokens === 0 ? 0 : 0.6,
    })
    const result = await adapter.translateBatch({
      ...request(['Only the owner may delete the file.']), budget: { maxCostUsd: 1.1, spentUsd: 0 },
    })
    expect(result.translations).toEqual([])
    expect(result.unresolvedMeaning).toEqual([{ id: 'app::key0', reason: 'permission' }])
    expect(result.aborted?.reason).toBe('budget')
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
  })

  it('review flagged: a review budget stop keeps the first-pass translations', async () => {
    const fixedPrice = ({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }) =>
      inputTokens + outputTokens === 0 ? 0 : 0.6
    const model = scriptedModel([output('einstellungsseite')])
    const reviewModel = scriptedModel([corrections('Einstellungsseite')])
    const adapter = new AiAdapter(config('google', { review: 'flagged' }), translation, {
      model, reviewModel, priceLookup: fixedPrice,
    })

    await expect(adapter.translateBatch({
      ...request(['Settings page']), budget: { maxCostUsd: 1.1, spentUsd: 0 },
    })).resolves.toMatchObject({
      translations: [{ translatedValue: 'einstellungsseite' }],
      aborted: { reason: 'budget', notReviewed: 1 },
    })
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
  })

  it('reports a persistently missing id with the response prefix', async () => {
    const model = scriptedModel([
      { json: { items: [] } },
      { json: { items: [] } },
      { json: { items: [] } },
    ])
    const adapter = new AiAdapter(config('google'), translation, { model })
    const result = await adapter.translateBatch(request())
    expect(result.errors).toEqual([{
      id: 'app::key0',
      error: 'response: id missing from model output after 2 attempts',
    }])
  })

  it('throws provider-prefixed fatal errors without exposing the key', async () => {
    const auth = new APICallError({
      message: 'rejected',
      url: 'https://provider.test',
      requestBodyValues: {},
      statusCode: 403,
      data: { error: { message: 'Permission denied' } },
    })
    const model = scriptedModel([auth])
    const adapter = new AiAdapter(config('google'), translation, { model })

    const error = await adapter.translateBatch(request()).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw new Error('Expected adapter error')
    expect(error.message).toMatch(/^google: Provider rejected API key/)
    expect(error.message).not.toContain('not-a-real-key')
  })

  it('throws a provider-prefixed unknown-model error', async () => {
    const missing = new APICallError({
      message: 'not found',
      url: 'https://provider.test',
      requestBodyValues: {},
      statusCode: 404,
      data: { error: { message: 'Model not found' } },
    })
    const adapter = new AiAdapter(
      config('google', { model: 'missing-model' }),
      translation,
      { model: scriptedModel([missing]) },
    )
    await expect(adapter.translateBatch(request())).rejects.toThrow(
      'google: model "missing-model" not found',
    )
  })

  it('retries statusless retryable API failures after 2, 4, and 8 seconds', async () => {
    vi.useFakeTimers()
    const unavailable = () => new APICallError({
      message: 'unavailable',
      url: 'https://provider.test',
      requestBodyValues: {},
      isRetryable: true,
    })
    const model = scriptedModel([unavailable(), unavailable(), unavailable(), output('Hallo')])
    const adapter = new AiAdapter(config('google'), { ...translation, retries: 3 }, { model, random: () => 0 })
    const pending = adapter.translateBatch(request())
    await vi.advanceTimersByTimeAsync(0)
    expect(model.doGenerateCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(model.doGenerateCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(model.doGenerateCalls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(3_999)
    expect(model.doGenerateCalls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(model.doGenerateCalls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(7_999)
    expect(model.doGenerateCalls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({
      translations: [{ translatedValue: 'Hallo' }],
    })
    expect(model.doGenerateCalls).toHaveLength(4)
    vi.useRealTimers()
  })

  it('does not retry a programming error, but retries a connection reset', async () => {
    vi.useFakeTimers()
    const broken = scriptedModel([new TypeError('x is not a function'), output('Hallo')])
    const failing = new AiAdapter(config('google'), translation, { model: broken })
    const failed = failing.translateBatch(request())
    await vi.runAllTimersAsync()
    await expect(failed).resolves.toMatchObject({ errors: [{ error: 'x is not a function' }] })
    expect(broken.doGenerateCalls).toHaveLength(1)

    const reset = scriptedModel([Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), output('Hallo')])
    const adapter = new AiAdapter(config('google'), translation, { model: reset })
    const pending = adapter.translateBatch(request())
    await vi.runAllTimersAsync()
    await expect(pending).resolves.toMatchObject({ translations: [{ translatedValue: 'Hallo' }] })
    expect(reset.doGenerateCalls).toHaveLength(2)
  })

  it('keeps collected and single-item retries within translation.concurrency', async () => {
    let active = 0
    let peak = 0
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        active++
        peak = Math.max(peak, active)
        await new Promise(resolve => setImmediate(resolve))
        active--
        return {
          content: [{ type: 'text', text: JSON.stringify({ items: [] }) }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          warnings: [],
        }
      },
    })
    const adapter = new AiAdapter(config('google', { batchSize: 40, rateLimit: { rpm: 100_000, tpm: 100_000_000 } }), { ...translation, concurrency: 2, retries: 3 }, { model })
    const result = await adapter.translateBatch(request(Array.from({ length: 30 }, (_, index) => `Item ${index}`)))
    expect(result.errors).toHaveLength(30)
    expect(model.doGenerateCalls.length).toBeGreaterThan(30)
    expect(peak).toBeLessThanOrEqual(2)
  })

  it('times out a stalled request, aborts it and retries; the timed-out attempt is counted', async () => {
    vi.useFakeTimers()
    const signals: Array<AbortSignal | undefined> = []
    const answers = scriptedModel([output('Hallo')])
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        signals.push(options.abortSignal)
        if (signals.length === 1) return new Promise<never>(() => undefined)
        return answers.doGenerate(options)
      },
    })
    const fixedPrice = ({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }) =>
      inputTokens + outputTokens === 0 ? 0 : 0.1
    const adapter = new AiAdapter(config('google', { requestTimeoutMs: 5_000 }), translation, { model, priceLookup: fixedPrice, random: () => 0 })
    const pending = adapter.translateBatch({ ...request(), budget: { maxCostUsd: 10, spentUsd: 0 } })
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    expect(signals[0]?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(signals[0]?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(2_000)
    const result = await pending
    expect(result).toMatchObject({ translations: [{ translatedValue: 'Hallo' }], usage: { requests: 2 } })
    expect(result.usage?.paidEquivalentUsd).toBeCloseTo(0.2)
    expect(loggerMocks.debug).toHaveBeenCalledWith('Retrying translation request in 2.0s (1/2)')
  })

  it('applies a default translation request timeout of 120 s', async () => {
    vi.useFakeTimers()
    let calls = 0
    const model = new MockLanguageModelV4({ doGenerate: async () => { calls++; return new Promise<never>(() => undefined) } })
    const adapter = new AiAdapter(config('google'), { ...translation, retries: 0 }, { model })
    const pending = adapter.translateBatch(request())
    await vi.waitFor(() => expect(calls).toBe(1))
    await vi.advanceTimersByTimeAsync(119_000)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(pending).resolves.toMatchObject({ errors: [{ id: 'app::key0', error: expect.stringContaining('timed out after 120s') }] })
  })

  it('lowers the batch size after batches keep timing out', async () => {
    vi.useFakeTimers()
    let calls = 0
    const translator = translatorModel(items => items.map(item => ({ id: item.id, text: `DE ${item.text}` })))
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => ++calls <= 2 ? new Promise<never>(() => undefined) : translator.doGenerate(options),
    })
    const adapter = new AiAdapter(config('google', { batchSize: 10, requestTimeoutMs: 1_000, rateLimit: { rpm: 100_000, tpm: 100_000_000 } }), { ...translation, concurrency: 1, retries: 0 }, { model })
    const pending = adapter.translateBatch(request(Array.from({ length: 30 }, (_, index) => `Item ${index}`)))
    let done = false
    void pending.finally(() => { done = true })
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
      expect(done).toBe(true)
    })
    const result = await pending
    expect(result.batchSizeChanges).toEqual([{ afterBatch: 2, from: 10, to: 5 }])
    expect(result.errors).toHaveLength(20)
    expect(result.translations).toHaveLength(10)
  })

  it('retries 5xx API failures', async () => {
    vi.useFakeTimers()
    const unavailable = new APICallError({
      message: 'unavailable',
      url: 'https://provider.test',
      requestBodyValues: {},
      statusCode: 503,
    })
    const model = scriptedModel([unavailable, output('Hallo')])
    const adapter = new AiAdapter(config('google'), translation, { model })
    const pending = adapter.translateBatch(request())
    await vi.runAllTimersAsync()
    await expect(pending).resolves.toMatchObject({
      translations: [{ translatedValue: 'Hallo' }],
    })
    expect(model.doGenerateCalls).toHaveLength(2)
    vi.useRealTimers()
  })

  it('lets the provider mark non-API errors retryable', async () => {
    vi.useFakeTimers()
    const meta = { ...resolveProvider(config('google')).meta, shouldRetry: () => true }
    const model = scriptedModel([new Error('transient agent failure'), output('Hallo')])
    const adapter = new AiAdapter(config('google'), translation, { model, meta })
    const pending = adapter.translateBatch(request())
    await vi.runAllTimersAsync()
    await expect(pending).resolves.toMatchObject({ translations: [{ translatedValue: 'Hallo' }] })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('lets the provider veto a retry its default rules would allow', async () => {
    vi.useFakeTimers()
    const meta = { ...resolveProvider(config('google')).meta, shouldRetry: () => false }
    const unavailable = new APICallError({
      message: 'unavailable',
      url: 'https://provider.test',
      requestBodyValues: {},
      statusCode: 503,
    })
    const model = scriptedModel([unavailable, output('Hallo')])
    const adapter = new AiAdapter(config('google'), translation, { model, meta })
    const pending = adapter.translateBatch(request()).catch(() => undefined)
    await vi.runAllTimersAsync()
    await pending
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('respects and caps a server-provided 429 wait', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const model = scriptedModel([rateLimitError({ retryAfter: '999' }), output('Hallo')])
    const adapter = new AiAdapter(config('google'), translation, { model })
    const pending = adapter.translateBatch(request())
    await vi.advanceTimersByTimeAsync(119_999)
    expect(model.doGenerateCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({ translations: [{ translatedValue: 'Hallo' }] })
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(loggerMocks.debug).toHaveBeenCalledWith('Retrying translation request in 120.0s (1/2)')
  })

  it('shares rate-limit overrides across concurrent batches', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const model = scriptedModel([output('Erste'), output('Zweite')])
    const adapter = new AiAdapter(
      config('google', { batchSize: 1, rateLimit: { rpm: 1 } }),
      { ...translation, concurrency: 2 },
      { model },
    )
    const pending = adapter.translateBatch(request(['First', 'Second']))
    await vi.advanceTimersByTimeAsync(0)
    expect(model.doGenerateCalls).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(59_999)
    expect(model.doGenerateCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({ translations: expect.any(Array) })
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(loggerMocks.debug).toHaveBeenCalledWith('Rate limiter waiting 60.0s')
  })

  it('resolves separate translation and review-model limits', () => {
    const configured = config('google', { model: 'translate-model', reviewModel: 'review-model' })
    const baseMeta = resolveProvider(configured).meta
    const limits = vi.fn(baseMeta.limits)

    new AiAdapter(configured, translation, {
      model: scriptedModel([output('unused')]),
      meta: { ...baseMeta, limits },
    })

    expect(limits).toHaveBeenCalledWith('free', 'translate-model')
    expect(limits).toHaveBeenCalledWith('free', 'review-model')
  })

  it('returns partial translations when Google daily quota is exhausted', async () => {
    const model = scriptedModel([output('Erste'), rateLimitError({ daily: true })])
    const adapter = new AiAdapter(
      config('google', { batchSize: 1 }),
      { ...translation, concurrency: 1 },
      { model },
    )

    await expect(adapter.translateBatch(request(['First', 'Second']))).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Erste' }],
      aborted: {
        reason: 'quota',
        message: expect.stringContaining('GenerateRequestsPerDayPerProjectPerModel-FreeTier'),
      },
    })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('returns partial translations when the next request exceeds the budget', async () => {
    const model = scriptedModel([output('Erste'), output('Zweite')])
    const fixedPrice = ({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }) =>
      inputTokens + outputTokens === 0 ? 0 : 0.6
    const adapter = new AiAdapter(
      config('google', { batchSize: 1 }),
      { ...translation, concurrency: 1 },
      { model, priceLookup: fixedPrice },
    )

    await expect(adapter.translateBatch({
      ...request(['First', 'Second']),
      budget: { maxCostUsd: 1.1, spentUsd: 0 },
    })).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Erste' }],
      usage: { requests: 1, paidEquivalentUsd: 0.6, costUsd: 0 },
      aborted: { reason: 'budget', message: expect.stringContaining('budget $1.10 reached') },
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('prices later budget reservations with the dated response model', async () => {
    const model = scriptedModel([output('Erste'), output('Zweite')], { modelId: 'mistral-small-2603' })
    const priceByModel = (
      { inputTokens, outputTokens }: { inputTokens: number; outputTokens: number },
      modelId: string,
    ) => {
      if (inputTokens + outputTokens === 0) return 0
      return modelId === 'mistral-small-2603' ? 0.7 : 0.4
    }
    const adapter = new AiAdapter(
      config('mistral', { model: 'mistral-small-latest', batchSize: 1 }),
      { ...translation, concurrency: 1 },
      { model, priceLookup: priceByModel },
    )

    await expect(adapter.translateBatch({
      ...request(['First', 'Second']),
      budget: { maxCostUsd: 1.2, spentUsd: 0 },
    })).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Erste' }],
      usage: { requests: 1, paidEquivalentUsd: 0.7, model: 'mistral/mistral-small-2603' },
      aborted: { reason: 'budget', message: expect.stringContaining('list price ($1.40') },
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('reserves budget before concurrent requests start', async () => {
    const model = scriptedModel([output('Erste'), output('Zweite')])
    const fixedPrice = ({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }) =>
      inputTokens + outputTokens === 0 ? 0 : 0.6
    const adapter = new AiAdapter(
      config('google', { batchSize: 1 }),
      { ...translation, concurrency: 2 },
      { model, priceLookup: fixedPrice },
    )

    const result = await adapter.translateBatch({
      ...request(['First', 'Second']),
      budget: { maxCostUsd: 1.1, spentUsd: 0 },
    })

    expect(result.translations).toHaveLength(1)
    expect(result).toMatchObject({
      usage: { requests: 1, paidEquivalentUsd: 0.6 },
      aborted: { reason: 'budget' },
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it.each([
    { name: '5xx', error: () => new APICallError({ message: 'unavailable', url: 'https://provider.test', requestBodyValues: {}, statusCode: 503 }), cost: 0.2 },
    { name: '429', error: () => rateLimitError(), cost: 0.1 },
  ])('retries a failed $name request under maxCost and prices it conservatively', async ({ error, cost }) => {
    vi.useFakeTimers()
    const fixedPrice = ({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }) =>
      inputTokens + outputTokens === 0 ? 0 : 0.1
    const model = scriptedModel([error(), output('Hallo')])
    const adapter = new AiAdapter(config('google', { tier: 'paid' }), translation, { model, priceLookup: fixedPrice })
    const pending = adapter.translateBatch({ ...request(), budget: { maxCostUsd: 10, spentUsd: 0 } })
    await vi.runAllTimersAsync()

    const result = await pending
    expect(result).toMatchObject({ translations: [{ translatedValue: 'Hallo' }], usage: { requests: 2 } })
    expect(result.aborted).toBeUndefined()
    expect(result.usage?.paidEquivalentUsd).toBeCloseTo(cost)
    expect(result.usage?.costUsd).toBeCloseTo(cost)
  })

  it('stops before the first request when budget pricing is unknown', async () => {
    const model = scriptedModel([output('Unused')])
    const adapter = new AiAdapter(config('google', { model: 'unknown' }), translation, {
      model,
      priceLookup: () => null,
    })

    await expect(adapter.translateBatch({
      ...request(),
      budget: { maxCostUsd: 1, spentUsd: 0 },
    })).resolves.toMatchObject({
      translations: [],
      usage: { requests: 0, paidEquivalentUsd: 0 },
      aborted: {
        reason: 'budget',
        message: 'Cannot enforce maxCost: no price data for google/unknown',
      },
    })
    expect(model.doGenerateCalls).toHaveLength(0)
  })

  it('keeps a valid same-batch item when a missing sibling hits daily quota', async () => {
    const model = scriptedModel([output('Erste'), rateLimitError({ daily: true })])
    const adapter = new AiAdapter(
      config('google', { batchSize: 2 }),
      { ...translation, concurrency: 2 },
      { model },
    )

    await expect(adapter.translateBatch(request(['First', 'Second']))).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Erste' }],
      aborted: { reason: 'quota' },
    })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('keeps a successful split half when its sibling hits daily quota', async () => {
    const model = scriptedModel([
      { json: 'invalid' },
      { json: 'still invalid' },
      output('Erste'),
      rateLimitError({ daily: true }),
    ])
    const adapter = new AiAdapter(config('google', { batchSize: 2 }), translation, { model })

    await expect(adapter.translateBatch(request(['First', 'Second']))).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Erste' }],
      aborted: { reason: 'quota' },
    })
    expect(model.doGenerateCalls).toHaveLength(4)
  })

  it('skips requests until Google exhaustion expires at midnight Pacific', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-12T06:59:00Z'))
    const model = scriptedModel([rateLimitError({ daily: true }), output('Hallo')])
    const adapter = new AiAdapter(config('google'), translation, { model })

    await expect(adapter.translateBatch(request())).resolves.toMatchObject({ aborted: { reason: 'quota' } })
    await expect(adapter.translateBatch(request())).resolves.toMatchObject({ aborted: { reason: 'quota' } })
    expect(model.doGenerateCalls).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(60_000)
    await expect(adapter.translateBatch(request())).resolves.toMatchObject({
      translations: [{ translatedValue: 'Hallo' }],
    })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('stops after persistent Mistral 429 responses with the monthly-cap hint', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const model = scriptedModel([
      rateLimitError({ provider: 'mistral' }),
      rateLimitError({ provider: 'mistral' }),
      rateLimitError({ provider: 'mistral' }),
    ])
    const adapter = new AiAdapter(config('mistral'), translation, { model })
    const pending = adapter.translateBatch(request())
    await vi.runAllTimersAsync()

    await expect(pending).resolves.toMatchObject({
      aborted: {
        reason: 'quota',
        message: expect.stringMatching(/^mistral rate limit persisted after 2 retries.*monthly token cap/),
      },
    })
    expect(model.doGenerateCalls).toHaveLength(3)
  })

  it('stops immediately at an explicit RPD limit', async () => {
    const model = scriptedModel([output('Erste'), output('Should not run')])
    const adapter = new AiAdapter(
      config('google', { batchSize: 1, rateLimit: { rpd: 1 } }),
      { ...translation, concurrency: 1 },
      { model },
    )

    await expect(adapter.translateBatch(request(['First', 'Second']))).resolves.toMatchObject({
      translations: [{ translatedValue: 'Erste' }],
      aborted: { reason: 'quota', message: 'explicit daily request limit of 1 exhausted' },
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('collects the retries of all batches into one request with each item\'s attempt and problem', async () => {
    const model = scriptedModel([
      output('Hallo'),
      output('Tschüss'),
      output('Einfach'),
      output('Hallo <x id="1">name</x>', 'Tschüss'),
      output('Tschüss <x id="1">name</x>'),
    ])
    const adapter = new AiAdapter(config('google', { batchSize: 1 }), translationConfig({ concurrency: 1, retries: 2, failureMode: 'continue' }), { model })
    const result = await adapter.translateBatch(request(['Hello <x id="1">name</x>', 'Bye <x id="1">name</x>', 'Plain']))

    expect(result.translations).toEqual(expect.arrayContaining([
      { id: 'app::key0', translatedValue: 'Hallo <x id="1">name</x>' },
      { id: 'app::key1', translatedValue: 'Tschüss <x id="1">name</x>' },
      { id: 'app::key2', translatedValue: 'Einfach' },
    ]))
    expect(result.errors).toBeUndefined()
    // 3 batches, one collected retry of 2 items, then the second item alone
    expect(model.doGenerateCalls).toHaveLength(5)
    const collected = z.object({ items: z.array(z.object({ id: z.string(), text: z.string(), previousAttempt: z.string(), problem: z.string() })) })
      .parse(JSON.parse(model.doGenerateCalls[3]!.prompt.filter(message => message.role === 'user')
        .flatMap(message => message.content).flatMap(part => part.type === 'text' ? [part.text] : []).join('')))
    expect(collected.items.map(item => [item.id, item.text, item.previousAttempt])).toEqual([
      ['1', 'Hello <x id="1">name</x>', 'Hallo'],
      ['2', 'Bye <x id="1">name</x>', 'Tschüss'],
    ])
    expect(collected.items.every(item => item.problem.length > 0)).toBe(true)
    expect(result.usage?.requests).toBe(5)
  })

  it('stops retrying an item of a collected retry after the configured attempts', async () => {
    const model = scriptedModel([output('Hallo'), output('Tschüss'), output('Hallo', 'Tschüss'), output('Hallo again'), output('Tschüss again')])
    const adapter = new AiAdapter(config('google', { batchSize: 1 }), translationConfig({ concurrency: 1, retries: 2, failureMode: 'continue' }), { model })
    const result = await adapter.translateBatch(request(['Hello <x id="1">name</x>', 'Bye <x id="1">name</x>']))

    expect(result.translations).toEqual([])
    expect(result.errors?.map(error => error.id).sort()).toEqual(['app::key0', 'app::key1'])
    // 2 batches, 1 collected retry, then 1 more each: two retries per item as before
    expect(model.doGenerateCalls).toHaveLength(5)
  })

  it('fails at once without a collected request when retries is 0', async () => {
    const model = scriptedModel([output('Hallo', 'Tschüss')])
    const adapter = new AiAdapter(config('google', { batchSize: 2 }), translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model })
    const result = await adapter.translateBatch(request(['Hello <x id="1">name</x>', 'Bye <x id="1">name</x>']))

    expect(result.translations).toEqual([])
    expect(result.errors?.map(error => error.id).sort()).toEqual(['app::key0', 'app::key1'])
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('leaves collected retries without result when the budget stops before they are sent', async () => {
    const model = scriptedModel([output('Hallo'), output('Tschüss'), output('Einfach'), output('Should not run')])
    const fixedPrice = ({ inputTokens, outputTokens }: { inputTokens: number; outputTokens: number }) => inputTokens + outputTokens === 0 ? 0 : 0.6
    const adapter = new AiAdapter(config('google', { batchSize: 1 }), translationConfig({ concurrency: 1, retries: 2, failureMode: 'continue' }), { model, priceLookup: fixedPrice })
    const result = await adapter.translateBatch({ ...request(['Hello <x id="1">name</x>', 'Bye <x id="1">name</x>', 'Plain']), budget: { maxCostUsd: 2, spentUsd: 0 } })

    expect(result).toMatchObject({ translations: [{ id: 'app::key2', translatedValue: 'Einfach' }], aborted: { reason: 'budget' } })
    expect(result.errors).toBeUndefined()
    expect(model.doGenerateCalls).toHaveLength(3)
  })

  it('stops before starting another batch after an exhausted item in abort mode', async () => {
    const model = scriptedModel([
      output('Broken'),
      output('Still broken'),
      output('Broken again'),
      output('Should not run'),
    ])
    const adapter = new AiAdapter(
      config('google', { batchSize: 1 }),
      translationConfig({ concurrency: 1, retries: 2, failureMode: 'abort' }),
      { model },
    )

    await expect(adapter.translateBatch(request([
      'Hello <x id="1">name</x>',
      'Second batch',
    ]))).rejects.toThrow(/^google: verify:/)
    expect(model.doGenerateCalls).toHaveLength(3)
  })

  it('does not retry later failed items in the same batch in abort mode', async () => {
    const model = scriptedModel([
      output('Broken first', 'Broken second'),
      output('Still broken'),
      output('Broken again'),
      output('Should not retry second item'),
    ])
    const adapter = new AiAdapter(
      config('google', { batchSize: 2 }),
      translationConfig({ concurrency: 1, retries: 2, failureMode: 'abort' }),
      { model },
    )

    await expect(adapter.translateBatch(request([
      'First <x id="1">name</x>',
      'Second <x id="2">count</x>',
    ]))).rejects.toThrow(/^google: verify:/)
    expect(model.doGenerateCalls).toHaveLength(3)
    const retryPrompts = model.doGenerateCalls.slice(1).map(call => JSON.stringify(call.prompt))
    expect(retryPrompts.every(prompt => prompt.includes('key0'))).toBe(true)
    expect(retryPrompts.every(prompt => !prompt.includes('key1'))).toBe(true)
  })

  it('does not request the second split half after the first fails in abort mode', async () => {
    const model = scriptedModel([
      { json: 'invalid batch' },
      { json: 'invalid batch again' },
      { json: 'invalid first half' },
      { json: 'invalid first half again' },
      output('Should not request second half'),
    ])
    const adapter = new AiAdapter(
      config('google', { batchSize: 2 }),
      translationConfig({ concurrency: 1, retries: 2, failureMode: 'abort' }),
      { model },
    )

    await expect(adapter.translateBatch(request(['First', 'Second']))).rejects.toThrow(
      /^google: response:/,
    )
    expect(model.doGenerateCalls).toHaveLength(4)
  })

  it('bills anthropic at the paid tier when no tier is configured', async () => {
    const model = scriptedModel([output('Hallo')], { provider: 'anthropic', modelId: 'claude-haiku-5-5' })
    const adapter = new AiAdapter(config('anthropic'), translation, { model })

    const result = await adapter.translateBatch(request())
    expect(result.usage).toMatchObject({ model: 'anthropic/claude-haiku-5-5', billing: 'paid' })
    expect(result.usage?.costUsd).toBeGreaterThan(0)
    expect(result.usage?.costUsd).toBe(result.usage?.paidEquivalentUsd)
  })

  it('retries anthropic 529 overloaded responses', async () => {
    vi.useFakeTimers()
    const overloaded = new APICallError({
      message: 'Overloaded',
      url: 'https://api.anthropic.com/v1/messages',
      requestBodyValues: {},
      statusCode: 529,
      data: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
    })
    const model = scriptedModel([overloaded, output('Hallo')])
    const adapter = new AiAdapter(config('anthropic'), translation, { model })
    const pending = adapter.translateBatch(request())
    await vi.runAllTimersAsync()
    await expect(pending).resolves.toMatchObject({ translations: [{ translatedValue: 'Hallo' }] })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('bills openai at the paid tier when no tier is configured', async () => {
    const model = scriptedModel([output('Hallo')], { provider: 'openai', modelId: 'gpt-6-luna' })
    const adapter = new AiAdapter(config('openai'), translation, { model })

    const result = await adapter.translateBatch(request())
    expect(result.usage).toMatchObject({ model: 'openai/gpt-6-luna', billing: 'paid' })
    expect(result.usage?.costUsd).toBeGreaterThan(0)
  })

  it('stops without retrying when openai reports insufficient_quota', async () => {
    const quota = new APICallError({
      message: 'You exceeded your current quota',
      url: 'https://api.openai.com/v1/responses',
      requestBodyValues: {},
      statusCode: 429,
      data: { error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'You exceeded your current quota' } },
    })
    const model = scriptedModel([quota, output('Hallo')])
    const adapter = new AiAdapter(config('openai'), translation, { model })

    await expect(adapter.translateBatch(request())).resolves.toMatchObject({
      translations: [],
      aborted: { reason: 'quota', message: expect.stringContaining('insufficient_quota') },
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('retries ordinary openai 429 responses', async () => {
    vi.useFakeTimers()
    const rateLimited = new APICallError({
      message: 'Rate limit reached',
      url: 'https://api.openai.com/v1/responses',
      requestBodyValues: {},
      statusCode: 429,
      responseHeaders: { 'retry-after': '1' },
      data: { error: { type: 'requests', code: 'rate_limit_exceeded', message: 'Rate limit reached' } },
    })
    const model = scriptedModel([rateLimited, output('Hallo')])
    const adapter = new AiAdapter(config('openai'), translation, { model })
    const pending = adapter.translateBatch(request())
    await vi.runAllTimersAsync()
    await expect(pending).resolves.toMatchObject({ translations: [{ translatedValue: 'Hallo' }] })
    expect(model.doGenerateCalls).toHaveLength(2)
  })

  it('validates config with ConfigError', () => {
    const model = scriptedModel([output('Hallo')])
    const adapter = new AiAdapter(config('google'), translation, { model })
    expect(() => adapter.validateConfig({ provider: 'google', apiKey: '' })).toThrow(ConfigError)
  })

  it.each([
    ['google', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash', 'x-goog-api-key'],
    ['mistral', 'https://api.mistral.ai/v1/models', 'authorization'],
  ] as const)('checks %s status with metadata fetch', async (provider, url, header) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }))
    const adapter = new AiAdapter(config(provider), translation, { model: scriptedModel([output('unused')]) })

    await expect(adapter.checkStatus()).resolves.toEqual({ available: true })
    expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'GET' }))
    const init = fetchMock.mock.calls[0]![1]
    expect(new Headers(init?.headers).has(header)).toBe(true)
    fetchMock.mockRestore()
  })

  it('reports available without a status request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const { statusRequest: _statusRequest, ...meta } = resolveProvider(config('google')).meta
    const adapter = new AiAdapter(config('google'), translation, { model: scriptedModel([]), meta })

    await expect(adapter.checkStatus()).resolves.toEqual({ available: true })
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockRestore()
  })

  it('returns status errors without throwing', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }))
    const adapter = new AiAdapter(config('mistral'), translation, { model: scriptedModel([output('unused')]) })
    await expect(adapter.checkStatus()).resolves.toEqual({ available: false, error: 'HTTP 401' })
    fetchMock.mockRestore()
  })
})

describe('AiAdapter with a subscription provider', () => {
  type RunnerStep = AgentRunResult | Error | ((request: AgentRunRequest) => Promise<AgentRunResult>)

  function itemsText(...texts: string[]): string {
    return JSON.stringify({ items: texts.map((text, index) => ({ id: String(index + 1), text })) })
  }

  function result(text: string, extra: Partial<AgentRunResult> = {}): AgentRunResult {
    return { text, finishReason: 'stop', usage: { inputTokens: 100, outputTokens: 20 }, ...extra }
  }

  function subscription(
    provider: 'claude-code' | 'codex',
    steps: RunnerStep[],
    options: { overrides?: Record<string, unknown>; preflight?: () => Promise<void>; translation?: TranslationConfig; priceLookup?: PriceLookup } = {},
  ) {
    const requests: AgentRunRequest[] = []
    const runner = {
      requests,
      preflight: vi.fn(options.preflight ?? (async () => {})),
      run: vi.fn(async (runRequest: AgentRunRequest) => {
        runner.requests.push(runRequest)
        const step = steps.shift()
        if (!step) throw new Error('no scripted agent step')
        if (step instanceof Error) throw step
        return typeof step === 'function' ? step(runRequest) : step
      }),
    }
    const aiConfig = AiConfigSchema.parse({ provider, review: false, ...options.overrides })
    const definition = createSubscriptionDefinition(provider, runner, 'low')
    const adapter = new AiAdapter(aiConfig, options.translation ?? translation, {
      model: definition.createModel(aiConfig, aiConfig.model),
      reviewModel: definition.createModel(aiConfig, aiConfig.reviewModel ?? aiConfig.model),
      meta: definition.meta,
      priceLookup: options.priceLookup ?? (() => 0.01),
    })
    return { adapter, runner }
  }

  it('translates and reviews through the agent runner with subscription billing and list price', async () => {
    const { adapter, runner } = subscription('claude-code', [
      result(itemsText('Hallo'), { modelId: 'claude-haiku-5-5', listPriceUsd: 0.002 }),
      result(JSON.stringify({ confirmedIds: [], corrections: [{ id: '1', text: 'Hallo!', reason: 'Tone' }] }), { listPriceUsd: 0.001 }),
    ], { overrides: { review: true } })

    const translated = await adapter.translateBatch(request())
    expect(translated).toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Hallo!' }],
      usage: { requests: 2, costUsd: 0, billing: 'subscription', model: 'claude-code/claude-haiku-5-5' },
    })
    expect(translated.usage?.paidEquivalentUsd).toBeCloseTo(0.003)
    expect(runner.preflight).toHaveBeenCalledOnce()
    expect(runner.requests[0]).toMatchObject({ model: 'claude-haiku-5-5', reasoning: 'low' })
  })

  it('aborts a stalled agent run at the request timeout and retries it', async () => {
    vi.useFakeTimers()
    let stalled: AbortSignal | undefined
    const { adapter, runner } = subscription('codex', [
      runRequest => new Promise<never>((_, reject) => {
        stalled = runRequest.abortSignal
        runRequest.abortSignal?.addEventListener('abort', () => reject(new Error('child killed')), { once: true })
      }),
      result(itemsText('Hallo')),
    ], { overrides: { requestTimeoutMs: 10_000 } })
    const pending = adapter.translateBatch(request())
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(stalled?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(3_000)
    await expect(pending).resolves.toMatchObject({ translations: [{ translatedValue: 'Hallo' }], usage: { requests: 2 } })
  })

  it('does not retry a timed-out agent when native cleanup failed', async () => {
    vi.useFakeTimers()
    const stalled = (runRequest: AgentRunRequest) => new Promise<never>((_, reject) => {
      runRequest.abortSignal?.addEventListener('abort', () => reject(new ExecutionCleanupError()), { once: true })
    })
    const { adapter, runner } = subscription('codex', [stalled, result(itemsText('Hallo'))], { overrides: { requestTimeoutMs: 10_000 } })
    const pending = expect(adapter.translateBatch(request())).rejects.toMatchObject({ code: 'CLEANUP_TIMEOUT' })
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(20_000)
    await pending
    expect(runner.requests).toHaveLength(1)
  })

  it('bounds cleanup when the timed-out agent never settles', async () => {
    vi.useFakeTimers()
    const blocked = Promise.withResolvers<AgentRunResult>()
    const { adapter, runner } = subscription('codex', [() => blocked.promise], { overrides: { requestTimeoutMs: 10_000 } })
    const pending = expect(adapter.translateBatch({ ...request(), shutdownTimeoutMs: 100 })).rejects.toMatchObject({ code: 'CLEANUP_TIMEOUT' })
    try {
      await vi.waitFor(() => expect(runner.requests).toHaveLength(1))
      await vi.advanceTimersByTimeAsync(11_000)
      await pending
      expect(runner.requests).toHaveLength(1)
    } finally { blocked.resolve(result(itemsText('Hallo'))) }
  })

  it('gives agent runs a 15 min default timeout and waits for the child to exit before the one retry', async () => {
    vi.useFakeTimers()
    const events: string[] = []
    const stalledRun = (name: string) => (runRequest: { abortSignal?: AbortSignal }) => new Promise<never>((_, reject) => {
      events.push(`start ${name}`)
      // The child takes 5 s to exit after the abort
      runRequest.abortSignal?.addEventListener('abort', () => setTimeout(() => {
        events.push(`exit ${name}`)
        reject(new Error('child killed'))
      }, 5_000), { once: true })
    })
    const { adapter, runner } = subscription('codex', [stalledRun('a'), stalledRun('b'), result(itemsText('Hallo'))])
    const pending = adapter.translateBatch(request())
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(899_000)
    expect(events).toEqual(['start a'])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(events).toEqual(['start a'])
    await vi.advanceTimersByTimeAsync(4_000)
    expect(events).toEqual(['start a'])
    await vi.advanceTimersByTimeAsync(1_000 + 3_000)
    expect(events).toEqual(['start a', 'exit a', 'start b'])
    await vi.advanceTimersByTimeAsync(905_000 + 10_000)
    await expect(pending).resolves.toMatchObject({ errors: [{ id: 'app::key0', error: expect.stringContaining('timed out after 900s') }] })
    expect(runner.requests).toHaveLength(2)
  })

  it('admits a request at the high end of the dry estimate\'s range', async () => {
    const priced: Array<{ inputTokens: number; outputTokens: number }> = []
    const recording: PriceLookup = (tokens) => {
      if (tokens.inputTokens + tokens.outputTokens > 0) priced.push({ inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens })
      return tokens.inputTokens + tokens.outputTokens === 0 ? 0 : 1
    }
    const ai = config('anthropic', { model: 'claude-sonnet-5-5', review: false })
    const loans = request(['Return the book to the shelf'])
    const estimate = await estimateAiRequest(loans, { config: ai, model: 'claude-sonnet-5-5', priceLookup: recording })
    priced.length = 0
    const adapter = new AiAdapter(ai, translation, { model: scriptedModel([output('Unused')]), priceLookup: recording })

    const result = await adapter.translateBatch({ ...loans, budget: { maxCostUsd: 0.5, spentUsd: 0 } })

    expect(result.aborted).toMatchObject({ reason: 'budget' })
    expect(estimate.requests).toBe(1)
    const high = UNCALIBRATED_RANGE.high
    expect(priced[0]).toEqual({ inputTokens: Math.ceil((estimate.inputTokens ?? 0) * high), outputTokens: Math.ceil((estimate.outputTokens ?? 0) * high) })
  })

  it('reports a subscription budget stop as billed $0 on the subscription', async () => {
    const { adapter, runner } = subscription('claude-code', [result(itemsText('Hallo'))], { priceLookup: () => 0.6 })

    await expect(adapter.translateBatch({ ...request(), budget: { maxCostUsd: 0.5, spentUsd: 0 } })).resolves.toMatchObject({
      translations: [],
      aborted: { reason: 'budget', message: expect.stringContaining('billed $0.00 on subscription') },
    })
    expect(runner.run).not.toHaveBeenCalled()
  })

  it('caps item retries at two concurrent agent runs', async () => {
    let active = 0
    let peak = 0
    const retry = async (runRequest: AgentRunRequest): Promise<AgentRunResult> => {
      active++
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 5))
      active--
      const id = /"id":\s*"(\d+)"/.exec(runRequest.prompt)?.[1] ?? '1'
      return result(JSON.stringify({ items: [{ id, text: `Text ${id}` }] }))
    }
    const { adapter, runner } = subscription('codex', [result(JSON.stringify({ items: [] })), retry, retry, retry, retry])

    const translated = await adapter.translateBatch(request(['One', 'Two', 'Three', 'Four']))
    expect(translated.translations).toHaveLength(4)
    expect(runner.run).toHaveBeenCalledTimes(5)
    expect(peak).toBe(2)
  })

  it('retries invalid JSON once, then splits the batch', async () => {
    const { adapter, runner } = subscription('codex', [
      result('not json'),
      result('still not json'),
      result(itemsText('Eins')),
      result(JSON.stringify({ items: [{ id: '2', text: 'Zwei' }] })),
    ])
    await expect(adapter.translateBatch(request(['One', 'Two']))).resolves.toMatchObject({
      translations: [
        { id: 'app::key0', translatedValue: 'Eins' },
        { id: 'app::key1', translatedValue: 'Zwei' },
      ],
    })
    expect(runner.run).toHaveBeenCalledTimes(4)
  })

  it('maps runner invalid-output to the retry and split path', async () => {
    const { adapter } = subscription('claude-code', [
      new AgentError('invalid-output', 'no structured output'),
      result(itemsText('Hallo')),
    ])
    await expect(adapter.translateBatch(request())).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Hallo' }],
    })
  })

  it('stops on a plan limit with partial results and pauses until the reset time', async () => {
    const resetAt = Date.now() + 60 * 60_000
    const { adapter, runner } = subscription('claude-code', [
      result(itemsText('Eins')),
      new AgentError('plan-limit', 'five_hour', { resetAt }),
    ], { overrides: { batchSize: 1 } })

    await expect(adapter.translateBatch(request(['One', 'Two']))).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Eins' }],
      aborted: { reason: 'quota', message: 'Claude subscription plan limit reached: five_hour' },
    })
    expect(runner.run).toHaveBeenCalledTimes(2)
    await expect(adapter.translateBatch(request(['Three']))).resolves.toMatchObject({
      translations: [],
      aborted: { reason: 'quota' },
    })
    expect(runner.run).toHaveBeenCalledTimes(2)
  })

  it('aborts the whole run on tool use and returns no translations', async () => {
    const { adapter, runner } = subscription('codex', [
      result(itemsText('Eins')),
      new AgentError('tool-use', 'AI_AGENT_TOOL_USE: Codex attempted tool activity "command_execution"'),
      result(itemsText('Drei')),
    ], { overrides: { batchSize: 1 } })

    await expect(adapter.translateBatch(request(['One', 'Two', 'Three']))).rejects.toThrow(/^AI_AGENT_TOOL_USE: codex/)
    expect(runner.run).toHaveBeenCalledTimes(2)
  })

  it.each([true, 'flagged'] as const)('aborts on tool use during review (review: %s)', async (review) => {
    const { adapter } = subscription('claude-code', [
      result(itemsText('settings page')),
      new AgentError('tool-use', 'tool'),
    ], { overrides: { review } })
    await expect(adapter.translateBatch(request(['settings page']))).rejects.toThrow(/^AI_AGENT_TOOL_USE/)
  })

  it('does not retry non-transient agent errors and retries transient ones', async () => {
    const { adapter, runner } = subscription('codex', [
      new AgentError('transient', 'stream disconnected'),
      result(itemsText('Hallo')),
    ])
    await expect(adapter.translateBatch(request())).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Hallo' }],
    })
    expect(runner.run).toHaveBeenCalledTimes(2)
  })

  it('reports a login problem instead of a rejected API key', async () => {
    const { adapter } = subscription('claude-code', [new AgentError('auth', 'expired')])
    await expect(adapter.translateBatch(request())).rejects.toThrow(/claude-code: not logged in to Claude subscription/)
  })

  it('caps concurrency at the provider maximum', async () => {
    let inFlight = 0
    let peak = 0
    const step = async (runRequest: AgentRunRequest): Promise<AgentRunResult> => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise(resolve => setTimeout(resolve, 5))
      inFlight--
      const payload = z.object({ items: z.array(z.object({ id: z.string() })) }).parse(JSON.parse(runRequest.prompt))
      return result(JSON.stringify({ items: payload.items.map(item => ({ id: item.id, text: 'X' })) }))
    }
    const { adapter } = subscription('codex', [step, step, step, step, step], {
      overrides: { batchSize: 1 },
      translation: { ...translation, concurrency: 5 },
    })
    const translated = await adapter.translateBatch(request(['A', 'B', 'C', 'D', 'E']))
    expect(translated.translations).toHaveLength(5)
    expect(peak).toBe(2)
  })

  it('does not send temperature for subscription providers', async () => {
    const model = scriptedModel([output('Hallo')], { provider: 'claude-code' })
    const aiConfig = AiConfigSchema.parse({ provider: 'claude-code', review: false, temperature: 0.7 })
    const meta = createSubscriptionDefinition('claude-code', { preflight: async () => {}, run: vi.fn() }, 'low').meta
    await new AiAdapter(aiConfig, translation, { model, meta }).translateBatch(request())
    expect(model.doGenerateCalls[0]?.temperature).toBeUndefined()
    expect(loggerMocks.debug).toHaveBeenCalledWith(expect.stringContaining('temperature is not supported by claude-code'))

    const apiModel = scriptedModel([output('Hallo')])
    await new AiAdapter(config('google', { temperature: 0.7, review: false }), translation, { model: apiModel }).translateBatch(request())
    expect(apiModel.doGenerateCalls[0]?.temperature).toBe(0.7)
  })

  it('does not send temperature to models that reject it', async () => {
    const rejecting = scriptedModel([output('Hallo')])
    await new AiAdapter(config('anthropic', { model: 'claude-haiku-5-5', temperature: 0.7 }), translation, { model: rejecting })
      .translateBatch(request())
    expect(rejecting.doGenerateCalls[0]?.temperature).toBeUndefined()
    expect(loggerMocks.debug).toHaveBeenCalledWith('temperature is not supported by claude-haiku-5-5; not sent')

    const accepting = scriptedModel([output('Hallo')])
    await new AiAdapter(config('anthropic', { model: 'claude-sonnet-4-5', temperature: 0.7 }), translation, { model: accepting })
      .translateBatch(request())
    expect(accepting.doGenerateCalls[0]?.temperature).toBe(0.7)
  })

  it.each([
    ['claude-haiku-5-5', false],
    ['claude-sonnet-5', false],
    ['claude-opus-4-7', false],
    ['claude-fable-5-1-20261001', false],
    ['o4-mini', false],
    ['gpt-5', false],
    ['gpt-6-luna', false],
    ['claude-sonnet-4-5', true],
    ['claude-haiku-4-5', true],
    ['gpt-5.1', true],
    ['gpt-4.1', true],
    ['gemini-3.6-flash', true],
    ['mistral-small-latest', true],
  ])('acceptsTemperature(%s) is %s', (model, expected) => {
    expect(acceptsTemperature(model)).toBe(expected)
  })

  it('enforces the budget at list price when a price is known', async () => {
    const { adapter, runner } = subscription('claude-code', [
      result(itemsText('Eins'), { listPriceUsd: 0.6 }),
      result(itemsText('Zwei'), { listPriceUsd: 0.6 }),
    ], { overrides: { batchSize: 1 }, priceLookup: () => 0.5, translation: { ...translation, concurrency: 1 } })
    await expect(adapter.translateBatch({
      ...request(['One', 'Two']),
      budget: { maxCostUsd: 1, spentUsd: 0 },
    })).resolves.toMatchObject({
      translations: [{ id: 'app::key0', translatedValue: 'Eins' }],
      aborted: { reason: 'budget', message: expect.stringContaining('budget $1.00 reached') },
    })
    expect(runner.run).toHaveBeenCalledOnce()
  })

  it('continues without price data and logs one notice', async () => {
    const { adapter, runner } = subscription('codex', [
      result(itemsText('Eins')),
      result(itemsText('Zwei')),
    ], { overrides: { batchSize: 1 }, priceLookup: () => null })
    const translated = await adapter.translateBatch({
      ...request(['One', 'Two']),
      budget: { maxCostUsd: 1, spentUsd: 0 },
    })
    expect(translated.translations).toHaveLength(2)
    expect(translated.aborted).toBeUndefined()
    expect(runner.run).toHaveBeenCalledTimes(2)
    const notices = loggerMocks.debug.mock.calls.filter(([message]) => String(message).includes('Cannot enforce maxCost'))
    expect(notices).toHaveLength(1)
  })

  it('adds the request overhead to the budget token estimate', async () => {
    const seen: number[] = []
    const { adapter } = subscription('codex', [result(itemsText('Hallo'))], {
      priceLookup: tokens => {
        seen.push(tokens.inputTokens)
        return 0.01
      },
    })
    await adapter.translateBatch({ ...request(), budget: { maxCostUsd: 10, spentUsd: 0 } })
    expect(Math.max(...seen)).toBeGreaterThanOrEqual(12_000)
  })

  describe('preflight', () => {
    it('runs once per adapter before the first request', async () => {
      const { adapter, runner } = subscription('claude-code', [result(itemsText('Eins')), result(itemsText('Zwei'))])
      await adapter.translateBatch(request(['One']))
      await adapter.translateBatch(request(['Two']))
      expect(runner.preflight).toHaveBeenCalledOnce()
      expect(runner.preflight.mock.invocationCallOrder[0]).toBeLessThan(runner.run.mock.invocationCallOrder[0] ?? 0)
    })

    it.each([
      ['sdk-missing', 'AI_SDK_MISSING: untrusted-sdk-message', /^AI_SDK_MISSING: Install the optional SDK/],
      ['cli-missing', 'untrusted-cli-message', /^AI_CLI_MISSING: Install the native CLI/],
      ['auth', 'AI_NOT_LOGGED_IN: untrusted-auth-message', /^AI_NOT_LOGGED_IN: Sign in/],
    ] as const)('turns %s into a ConfigError', async (kind, message, expected) => {
      const { adapter, runner } = subscription('claude-code', [], {
        preflight: async () => {
          throw new AgentError(kind, message)
        },
      })
      const error = await adapter.translateBatch(request()).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(ConfigError)
      expect(error instanceof Error && error.message).toMatch(expected)
      expect(error instanceof Error && error.message).not.toContain('untrusted-')
      expect(runner.run).not.toHaveBeenCalled()
    })

    it('is not run by estimate', async () => {
      const { adapter, runner } = subscription('codex', [], {
        preflight: async () => {
          throw new AgentError('sdk-missing', 'missing')
        },
      })
      const estimate = await adapter.estimate(request())
      expect(estimate).toMatchObject({ requests: 1, billing: 'subscription', costUsd: 0 })
      expect(runner.preflight).not.toHaveBeenCalled()
    })
  })

  it('adds the request overhead per request to estimates', async () => {
    const plain = await estimateAiRequest(request(['One', 'Two']), {
      config: AiConfigSchema.parse({ provider: 'google', apiKey: 'k', batchSize: 1 }),
      model: 'claude-haiku-5-5',
      priceLookup: () => 0,
    })
    const agent = await estimateAiRequest(request(['One', 'Two']), {
      config: AiConfigSchema.parse({ provider: 'claude-code', batchSize: 1 }),
      model: 'claude-haiku-5-5',
      priceLookup: () => 0,
    })
    expect(agent.requests).toBe(plain.requests)
    expect(known(agent.inputTokens) - known(plain.inputTokens)).toBe(plain.requests * 1300)
    expect(agent).toMatchObject({ billing: 'subscription', costUsd: 0 })
  })
})

describe('AiAdapter execution control', () => {
  it('cancels a held API request without retrying or starting queued batches', async () => {
    const entered = Promise.withResolvers<AbortSignal | undefined>()
    const held = Promise.withResolvers<void>()
    const model = scriptedModel([output('Hallo')])
    const original = model.doGenerate.bind(model)
    const send = vi.spyOn(model, 'doGenerate').mockImplementation(async options => {
      entered.resolve(options.abortSignal)
      await held.promise
      return original(options)
    })
    const adapter = new AiAdapter(config('anthropic', { batchSize: 1 }), { ...translation, concurrency: 1 }, { model })
    const controller = new AbortController()
    const running = adapter.translateBatch({ ...request(['Hello', 'Goodbye']), signal: controller.signal })
    const native = await entered.promise
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(native?.aborted).toBe(true)
    expect(send).toHaveBeenCalledOnce()
    held.resolve()
  })

  it('interrupts a held review request at its original deadline', async () => {
    vi.useFakeTimers()
    const entered = Promise.withResolvers<AbortSignal | undefined>()
    const held = Promise.withResolvers<void>()
    const model = scriptedModel([corrections('Guten Tag')])
    const original = model.doGenerate.bind(model)
    const send = vi.spyOn(model, 'doGenerate').mockImplementation(async options => {
      entered.resolve(options.abortSignal)
      await held.promise
      return original(options)
    })
    const adapter = new AiAdapter(config('anthropic'), translation, { model, reviewModel: model })
    const running = adapter.review({
      ...request(), deadlineAt: Date.now() + 100,
      texts: [{ ...request().texts[0]!, translation: 'Hallo', flags: ['glossary: use term'] }],
    })
    const outcome = expect(running).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' })
    const native = await entered.promise
    await vi.advanceTimersByTimeAsync(100)
    await outcome
    expect(native?.aborted).toBe(true)
    expect(send).toHaveBeenCalledOnce()
    held.resolve()
  })

  it('keeps the original deadline while waiting to retry a transient API failure', async () => {
    vi.useFakeTimers()
    const entered = Promise.withResolvers<void>()
    const model = scriptedModel([
      new APICallError({ message: 'temporary', url: 'https://provider.test', requestBodyValues: {}, statusCode: 500, isRetryable: true }),
      output('Hallo'),
    ])
    const original = model.doGenerate.bind(model)
    const send = vi.spyOn(model, 'doGenerate').mockImplementation(options => { entered.resolve(); return original(options) })
    const adapter = new AiAdapter(config('anthropic'), translation, { model })
    const running = adapter.translateBatch({ ...request(), deadlineAt: Date.now() + 100 })
    const outcome = expect(running).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' })
    await entered.promise
    await vi.advanceTimersByTimeAsync(100)
    await outcome
    await vi.advanceTimersByTimeAsync(5_000)
    expect(send).toHaveBeenCalledOnce()
  })

  it('does not share a cancelled readiness flight with an independent caller', async () => {
    const entered = Promise.withResolvers<void>()
    const firstReady = Promise.withResolvers<void>()
    const secondReady = Promise.withResolvers<void>()
    const preflight = vi.fn<AgentRunner['preflight']>()
      .mockImplementationOnce(() => firstReady.promise)
      .mockImplementationOnce(() => { entered.resolve(); return secondReady.promise })
    const ai = AiConfigSchema.parse({ provider: 'claude-code', review: false })
    const model = scriptedModel([output('Hallo')])
    const meta = createSubscriptionDefinition('claude-code', { preflight, run: vi.fn() }, 'low').meta
    const adapter = new AiAdapter(ai, translation, { model, meta })
    const controller = new AbortController()
    const first = adapter.translateBatch({ ...request(), signal: controller.signal })
    const firstOutcome = expect(first).rejects.toMatchObject({ code: 'CANCELLED' })
    const second = adapter.translateBatch(request())
    await entered.promise
    controller.abort()
    secondReady.resolve()
    await expect(second).resolves.toMatchObject({ translations: [{ translatedValue: 'Hallo' }] })
    expect(preflight).toHaveBeenCalledTimes(2)
    firstReady.resolve()
    await firstOutcome
  })

  it('resets interrupted readiness and preserves deadline metadata through the agent bridge', async () => {
    const entered = Promise.withResolvers<{ signal?: AbortSignal; deadlineAt?: number } | undefined>()
    const held = Promise.withResolvers<void>()
    const preflight = vi.fn<AgentRunner['preflight']>()
      .mockImplementationOnce(control => { entered.resolve(control); return held.promise })
      .mockResolvedValue(undefined)
    const calls: AgentRunRequest[] = []
    const provider = createSubscriptionDefinition('claude-code', {
      preflight,
      run: async req => {
        calls.push(req)
        return { text: JSON.stringify({ items: [{ id: '1', text: 'Hallo' }] }), finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5 } }
      },
    }, 'low')
    const ai = AiConfigSchema.parse({ provider: 'claude-code', review: false })
    const adapter = new AiAdapter(ai, translation, { model: provider.createModel(ai, undefined), meta: provider.meta })
    const controller = new AbortController()
    const deadlineAt = Date.now() + 60_000
    const running = adapter.translateBatch({ ...request(), signal: controller.signal, deadlineAt })
    const control = await entered.promise
    expect(control?.deadlineAt).toBe(deadlineAt)
    controller.abort()
    expect(control?.signal?.aborted).toBe(true)
    expect(calls).toHaveLength(0)
    held.resolve()
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(adapter.translateBatch({ ...request(), deadlineAt })).resolves.toMatchObject({ translations: [{ translatedValue: 'Hallo' }] })
    expect(preflight).toHaveBeenCalledTimes(2)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.deadlineAt).toBe(deadlineAt)
    expect(calls[0]?.abortSignal).toBeInstanceOf(AbortSignal)
  })
})

/** A token count the test needs known */
function known(value: number | null | undefined): number {
  if (value === null || value === undefined) throw new Error('unknown token count')
  return value
}
