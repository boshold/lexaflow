import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import type { DeepLConfig, TranslationConfig } from '../../../../src/types/config.js'
import {
  mockBatchResult,
  mockBatchResultWithErrors,
  mockAdapterStatusAvailable,
} from '../../../fixtures/mock-deepl-response.js'

const deeplMocks = vi.hoisted(() => ({
  translateText: vi.fn(),
  getUsage: vi.fn(),
}))

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
}))

vi.mock('deepl-node', () => {
  class DeepLError extends Error {
    httpStatusCode?: number
    shouldRetry = false
    constructor(message: string, status?: number) {
      super(message)
      this.httpStatusCode = status
      this.shouldRetry = status === 429 || (status !== undefined && status >= 500)
    }
  }
  return {
    Translator: vi.fn(function () {
      return {
        translateText: deeplMocks.translateText,
        getUsage: deeplMocks.getUsage,
      }
    }),
    DeepLError,
    TooManyRequestsError: class TooManyRequestsError extends DeepLError { constructor(message: string) { super(message, 429) } },
    ConnectionError: class ConnectionError extends DeepLError { constructor(message: string) { super(message); this.shouldRetry = true } },
    AuthorizationError: class AuthorizationError extends DeepLError { constructor(message: string) { super(message, 403) } },
    QuotaExceededError: class QuotaExceededError extends DeepLError { constructor(message: string) { super(message, 456) } },
  }
})

vi.mock('../../../../src/utils/logger.js', () => ({
  createLogger: () => loggerMocks,
}))

import { DeepLAdapter } from '../../../../src/adapters/deepl/adapter.js'
import * as deeplMock from 'deepl-node'
import { translationConfig } from '../../../support/config.js'

const mockTranslateText = deeplMocks.translateText
const mockGetUsage = deeplMocks.getUsage

const defaultDeepLConfig: DeepLConfig = {
  apiKey: 'test-key',
  freeApi: false,
  modelType: 'quality_optimized',
  formality: 'prefer_more',
  formalityPerLocale: {},
  splitSentences: '0',
  glossaryIds: {},
  customInstructions: [],
  batchSize: 50,
  includeKeyContext: true,
}

const defaultTranslationConfig: TranslationConfig = translationConfig({ concurrency: 3, retries: 3, failureMode: 'continue' })

function deeplResult(text: string, billed = 10) {
  return { text, billedCharacters: billed }
}

function reqText(key: string, value: string, extra: { context?: string; example?: string } = {}) {
  return { id: `common::${key}::::`, key, value, ...extra }
}

describe('DeepLAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends correct parameters to deepl-node', async () => {
    mockTranslateText.mockResolvedValue([deeplResult('Startseite')])

    const adapter = new DeepLAdapter(defaultDeepLConfig, defaultTranslationConfig)
    await adapter.translateBatch({
      texts: [reqText('nav.home', 'Home')],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(mockTranslateText).toHaveBeenCalledWith(
      ['Home'],
      'en',
      'de',
      expect.objectContaining({
        tagHandling: 'xml',
        ignoreTags: ['x'],
        splitSentences: '0',
        formality: 'prefer_more',
        modelType: 'quality_optimized',
      }),
    )
    expect(deeplMock.Translator).toHaveBeenCalledWith('test-key', { maxRetries: 0 })
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      'Request en → de: 1 text(s), 4 character(s)',
    )
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.stringMatching(/^Response en → de: 1 text\(s\), 10 billed character\(s\), \d+ms$/),
    )
  })

  it('includes context string with Key: path per spec', async () => {
    mockTranslateText.mockResolvedValue([deeplResult('Startseite')])

    const adapter = new DeepLAdapter(defaultDeepLConfig, defaultTranslationConfig)
    await adapter.translateBatch({
      texts: [reqText('nav.home', 'Home', { context: 'Navigation' })],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(mockTranslateText).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        context: expect.stringContaining('Key: nav.home'),
      }),
    )
  })

  it('includes XML tag handling parameters', async () => {
    mockTranslateText.mockResolvedValue([deeplResult('Startseite')])

    const adapter = new DeepLAdapter(defaultDeepLConfig, defaultTranslationConfig)
    await adapter.translateBatch({
      texts: [reqText('a', '<x id="1">name</x>')],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(mockTranslateText).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        tagHandling: 'xml',
        ignoreTags: ['x'],
      }),
    )
  })

  it('applies per-locale formality', async () => {
    mockTranslateText.mockResolvedValue([deeplResult('Hola')])

    const config: DeepLConfig = {
      ...defaultDeepLConfig,
      formalityPerLocale: { es: 'less' },
    }
    const adapter = new DeepLAdapter(config, defaultTranslationConfig)
    await adapter.translateBatch({
      texts: [reqText('a', 'Hello')],
      sourceLocale: 'en',
      targetLocale: 'es',
    })

    expect(mockTranslateText).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ formality: 'less' }),
    )
  })

  it('applies glossary ID per locale', async () => {
    mockTranslateText.mockResolvedValue([deeplResult('Hallo')])

    const config: DeepLConfig = {
      ...defaultDeepLConfig,
      glossaryIds: { de: 'glossary-123' },
    }
    const adapter = new DeepLAdapter(config, defaultTranslationConfig)
    await adapter.translateBatch({
      texts: [reqText('a', 'Hello')],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(mockTranslateText).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ glossary: 'glossary-123' }),
    )
  })

  it('continue mode collects errors without throwing', async () => {
    mockTranslateText.mockRejectedValue(new Error('quota exceeded'))

    const adapter = new DeepLAdapter(defaultDeepLConfig, {
      ...defaultTranslationConfig,
      retries: 0,
      failureMode: 'continue',
    })
    const result = await adapter.translateBatch({
      texts: [reqText('nav.about', 'About')],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(result.errors).toBeDefined()
    expect(result.errors!.length).toBeGreaterThan(0)
    expect(result.errors![0]!.error).toContain('quota exceeded')
    // Verify structure matches mockBatchResultWithErrors shape
    expect(result.errors![0]).toHaveProperty('id')
    expect(result.errors![0]).toHaveProperty('error')
  })

  it('abort mode throws on first error', async () => {
    mockTranslateText.mockRejectedValue(new Error('quota exceeded'))

    const adapter = new DeepLAdapter(defaultDeepLConfig, {
      ...defaultTranslationConfig,
      retries: 0,
      failureMode: 'abort',
    })

    await expect(
      adapter.translateBatch({
        texts: [reqText('a', 'Hello')],
        sourceLocale: 'en',
        targetLocale: 'de',
      }),
    ).rejects.toThrow('quota exceeded')
  })

  it('abort mode does not start batches queued after a failure', async () => {
    mockTranslateText.mockRejectedValue(new Error('failed'))
    const adapter = new DeepLAdapter({ ...defaultDeepLConfig, batchSize: 1 }, {
      ...defaultTranslationConfig,
      concurrency: 1,
      retries: 0,
      failureMode: 'abort',
    })

    await expect(adapter.translateBatch({
      texts: [reqText('a', 'A'), reqText('b', 'B'), reqText('c', 'C')],
      sourceLocale: 'en',
      targetLocale: 'de',
    })).rejects.toThrow('failed')
    expect(mockTranslateText).toHaveBeenCalledOnce()
  })

  it.each([
    ['429', () => new deeplMock.TooManyRequestsError('busy')],
    ['connection failure', () => new deeplMock.ConnectionError('unavailable')],
  ])('retries %s errors then succeeds', async (_name, createError) => {
    vi.useFakeTimers()
    mockTranslateText.mockRejectedValueOnce(createError()).mockResolvedValue([deeplResult('Hallo')])

    const adapter = new DeepLAdapter(defaultDeepLConfig, {
      ...defaultTranslationConfig,
      retries: 1,
    })
    const result = adapter.translateBatch({
      texts: [reqText('a', 'Hello')],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    await vi.runAllTimersAsync()
    await expect(result).resolves.toMatchObject({
      translations: [{ id: 'common::a::::', translatedValue: 'Hallo' }],
    })
    expect(mockTranslateText).toHaveBeenCalledTimes(2)
  })

  it('returns errors when retry attempts are exhausted in continue mode', async () => {
    vi.useFakeTimers()
    mockTranslateText.mockRejectedValue(new deeplMock.TooManyRequestsError('busy'))
    const adapter = new DeepLAdapter(defaultDeepLConfig, {
      ...defaultTranslationConfig,
      retries: 2,
      failureMode: 'continue',
    })
    const result = adapter.translateBatch({
      texts: [reqText('a', 'Hello')],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    await vi.runAllTimersAsync()
    await expect(result).resolves.toMatchObject({
      errors: [{ id: 'common::a::::', error: 'busy' }],
    })
    expect(mockTranslateText).toHaveBeenCalledTimes(3)
  })

  it('throws after retry attempts are exhausted in abort mode', async () => {
    vi.useFakeTimers()
    mockTranslateText.mockRejectedValue(new deeplMock.ConnectionError('unavailable'))
    const adapter = new DeepLAdapter(defaultDeepLConfig, {
      ...defaultTranslationConfig,
      retries: 1,
      failureMode: 'abort',
    })
    const result = expect(adapter.translateBatch({
      texts: [reqText('a', 'Hello')],
      sourceLocale: 'en',
      targetLocale: 'de',
    })).rejects.toThrow('unavailable')

    await vi.runAllTimersAsync()
    await result
    expect(mockTranslateText).toHaveBeenCalledTimes(2)
  })

  it.each([
    new deeplMock.AuthorizationError('invalid key'),
    new deeplMock.QuotaExceededError('quota exceeded'),
    new Error('unknown'),
  ])('does not retry non-retryable errors', async (error) => {
    mockTranslateText.mockRejectedValue(error)
    const adapter = new DeepLAdapter(defaultDeepLConfig, {
      ...defaultTranslationConfig,
      retries: 3,
      failureMode: 'continue',
    })

    await adapter.translateBatch({
      texts: [reqText('a', 'Hello')],
      sourceLocale: 'en',
      targetLocale: 'de',
    }).catch(() => undefined)
    expect(mockTranslateText).toHaveBeenCalledOnce()
  })

  it.each<[{ targetLocale?: string; formalityPerLocale?: Record<string, string> }, string]>([
    [{ targetLocale: 'xx-YY' }, 'DeepL does not support target locale "xx-YY"'],
    [{ formalityPerLocale: { de: 'formal' } }, 'Invalid deepl.formalityPerLocale value "formal" for de'],
  ])('rejects an unsupported setting before any request: %o', async (setting, message) => {
    const { targetLocale = 'de', ...config } = setting
    const adapter = new DeepLAdapter({ ...defaultDeepLConfig, ...config }, defaultTranslationConfig)
    await expect(adapter.translateBatch({ texts: [reqText('a', 'Hello')], sourceLocale: 'en', targetLocale })).rejects.toThrow(message)
    expect(mockTranslateText).not.toHaveBeenCalled()
  })

  it('retries 5xx errors', async () => {
    vi.useFakeTimers()
    mockTranslateText.mockRejectedValueOnce(Object.assign(new deeplMock.DeepLError('Service unavailable'), { httpStatusCode: 503 })).mockResolvedValue([deeplResult('Hallo')])
    const adapter = new DeepLAdapter(defaultDeepLConfig, { ...defaultTranslationConfig, retries: 1 })
    const result = adapter.translateBatch({ texts: [reqText('a', 'Hello')], sourceLocale: 'en', targetLocale: 'de' })
    await vi.runAllTimersAsync()
    await expect(result).resolves.toMatchObject({ translations: [{ translatedValue: 'Hallo' }] })
    expect(mockTranslateText).toHaveBeenCalledTimes(2)
  })

  it('stops at an exhausted quota: no further batch or locale is sent, unsent items stay without error', async () => {
    mockTranslateText.mockRejectedValue(new deeplMock.QuotaExceededError('Quota for this billing period has been exceeded'))
    const adapter = new DeepLAdapter({ ...defaultDeepLConfig, batchSize: 1 }, { ...defaultTranslationConfig, concurrency: 1 })

    const first = await adapter.translateBatch({ texts: [reqText('a', 'Hello'), reqText('b', 'Bye')], sourceLocale: 'en', targetLocale: 'de' })
    expect(first).toMatchObject({ translations: [], aborted: { reason: 'quota', message: expect.stringContaining('Quota') } })
    expect(first.errors).toBeUndefined()
    const second = await adapter.translateBatch({ texts: [reqText('a', 'Hello')], sourceLocale: 'en', targetLocale: 'fr' })
    expect(second).toMatchObject({ translations: [], aborted: { reason: 'quota' } })
    expect(mockTranslateText).toHaveBeenCalledOnce()
  })

  it('fails the call at a rejected key and sends nothing more', async () => {
    mockTranslateText.mockRejectedValue(new deeplMock.AuthorizationError('Authorization failure, check auth_key'))
    const adapter = new DeepLAdapter({ ...defaultDeepLConfig, batchSize: 1 }, { ...defaultTranslationConfig, concurrency: 1, failureMode: 'continue' })

    await expect(adapter.translateBatch({ texts: [reqText('a', 'Hello'), reqText('b', 'Bye')], sourceLocale: 'en', targetLocale: 'de' }))
      .rejects.toThrow('Authorization failure')
    await expect(adapter.translateBatch({ texts: [reqText('a', 'Hello')], sourceLocale: 'en', targetLocale: 'fr' }))
      .rejects.toThrow('Authorization failure')
    expect(mockTranslateText).toHaveBeenCalledOnce()
  })

  it('checkStatus returns adapter status with quota', async () => {
    mockGetUsage.mockResolvedValue({
      character: {
        count: mockAdapterStatusAvailable.characterCount,
        limit: mockAdapterStatusAvailable.characterLimit,
        limitReached: () => false,
      },
    })

    const adapter = new DeepLAdapter(defaultDeepLConfig, defaultTranslationConfig)
    const status = await adapter.checkStatus()

    expect(status).toEqual(mockAdapterStatusAvailable)
  })

  it('checkStatus returns unavailable on error', async () => {
    mockGetUsage.mockRejectedValue(new Error('network error'))

    const adapter = new DeepLAdapter(defaultDeepLConfig, defaultTranslationConfig)
    const status = await adapter.checkStatus()

    expect(status).toEqual({ available: false })
  })

  it('respects concurrency limit', async () => {
    let concurrent = 0
    let maxConcurrent = 0
    mockTranslateText.mockImplementation(async () => {
      concurrent++
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      await new Promise(r => setTimeout(r, 10))
      concurrent--
      return [deeplResult('X')]
    })

    const adapter = new DeepLAdapter(defaultDeepLConfig, {
      ...defaultTranslationConfig,
      concurrency: 2,
      retries: 0,
    })

    // 4 texts with different contexts to create multiple batches
    await adapter.translateBatch({
      texts: [
        reqText('a', 'A', { context: 'ctx1' }),
        reqText('b', 'B', { context: 'ctx2' }),
        reqText('c', 'C', { context: 'ctx3' }),
        reqText('d', 'D', { context: 'ctx4' }),
      ],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(maxConcurrent).toBeLessThanOrEqual(2)
    expect(mockTranslateText).toHaveBeenCalledTimes(4)
  })

  it('returns translations keyed by id matching mockBatchResult shape', async () => {
    mockTranslateText.mockResolvedValue(
      mockBatchResult.translations.map((t) =>
        deeplResult(t.translatedValue, Math.ceil(mockBatchResult.billedCharacters! / mockBatchResult.translations.length)),
      ),
    )

    const adapter = new DeepLAdapter(defaultDeepLConfig, defaultTranslationConfig)
    const result = await adapter.translateBatch({
      texts: mockBatchResult.translations.map((t) => reqText(t.key!, 'source')),
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(result.translations).toHaveLength(mockBatchResult.translations.length)
    for (const translation of result.translations) {
      expect(translation).toHaveProperty('id')
      expect(translation).toHaveProperty('translatedValue')
    }
  })

  it('round trips the entry id from request to translation', async () => {
    mockTranslateText.mockResolvedValue([deeplResult('Startseite'), deeplResult('Über uns')])

    const adapter = new DeepLAdapter(defaultDeepLConfig, defaultTranslationConfig)
    const result = await adapter.translateBatch({
      texts: [reqText('nav.home', 'Home'), reqText('nav.about', 'About')],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    const byId = new Map(result.translations.map((t) => [t.id, t.translatedValue]))
    expect(byId.get('common::nav.home::::')).toBe('Startseite')
    expect(byId.get('common::nav.about::::')).toBe('Über uns')
  })

  it('errors carry the entry id', async () => {
    mockTranslateText.mockRejectedValue(new Error('quota exceeded'))

    const adapter = new DeepLAdapter(defaultDeepLConfig, {
      ...defaultTranslationConfig,
      retries: 0,
      failureMode: 'continue',
    })
    const result = await adapter.translateBatch({
      texts: [reqText('nav.about', 'About')],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(result.errors![0]!.id).toBe('common::nav.about::::')
  })

  it('splits into batches using config.batchSize', async () => {
    mockTranslateText.mockImplementation(async (texts: string[]) =>
      texts.map(() => deeplResult('X')),
    )

    // batchSize 2, 5 context-free texts → 3 batches (2 + 2 + 1)
    const adapter = new DeepLAdapter({ ...defaultDeepLConfig, batchSize: 2 }, defaultTranslationConfig)
    await adapter.translateBatch({
      texts: Array.from({ length: 5 }, (_, i) => reqText(`k${i}`, `V${i}`)),
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(mockTranslateText).toHaveBeenCalledTimes(3)
  })
})

describe('DeepL execution control', () => {
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

  it('stops waiting for a held SDK call and never dispatches the queued batch', async () => {
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<unknown>()
    mockTranslateText.mockImplementation(() => { entered.resolve(); return held.promise })
    const adapter = new DeepLAdapter({ ...defaultDeepLConfig, batchSize: 1 }, { ...defaultTranslationConfig, concurrency: 1 })
    const controller = new AbortController()
    const running = adapter.translateBatch({
      texts: [reqText('a', 'Hello'), reqText('b', 'Goodbye')], sourceLocale: 'en', targetLocale: 'de', signal: controller.signal,
    })
    await entered.promise
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(mockTranslateText).toHaveBeenCalledOnce()
    held.resolve([deeplResult('Hallo')])
  })

  it('retains deadline classification during a held usage lookup', async () => {
    vi.useFakeTimers()
    const held = Promise.withResolvers<unknown>()
    mockGetUsage.mockReturnValue(held.promise)
    const adapter = new DeepLAdapter(defaultDeepLConfig, defaultTranslationConfig)
    const running = adapter.checkStatus({ deadlineAt: Date.now() + 100 })
    const outcome = expect(running).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' })
    await vi.advanceTimersByTimeAsync(100)
    await outcome
    held.resolve({})
  })
})
