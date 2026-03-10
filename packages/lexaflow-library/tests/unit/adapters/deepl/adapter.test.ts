import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { DeepLConfig, TranslationConfig } from '../../../../src/types/config.js'
import {
  mockBatchResult,
  mockBatchResultWithErrors,
  mockAdapterStatusAvailable,
} from '../../../fixtures/mock-deepl-response.js'

// Mock deepl-node before imports
vi.mock('deepl-node', () => {
  const mockTranslateText = vi.fn()
  const mockGetUsage = vi.fn()

  return {
    Translator: vi.fn().mockImplementation(() => ({
      translateText: mockTranslateText,
      getUsage: mockGetUsage,
    })),
    __mockTranslateText: mockTranslateText,
    __mockGetUsage: mockGetUsage,
  }
})

import { DeepLAdapter } from '../../../../src/adapters/deepl/adapter.js'
import * as deeplMock from 'deepl-node'

const mockTranslateText = (deeplMock as any).__mockTranslateText as ReturnType<typeof vi.fn>
const mockGetUsage = (deeplMock as any).__mockGetUsage as ReturnType<typeof vi.fn>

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

const defaultTranslationConfig: TranslationConfig = {
  concurrency: 3,
  retries: 3,
  failureMode: 'continue',
}

function deeplResult(text: string, billed = 10) {
  return { text, billedCharacters: billed }
}

describe('DeepLAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('sends correct parameters to deepl-node', async () => {
    mockTranslateText.mockResolvedValue([deeplResult('Startseite')])

    const adapter = new DeepLAdapter(defaultDeepLConfig, defaultTranslationConfig)
    await adapter.translateBatch({
      texts: [{ key: 'nav.home', value: 'Home' }],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(mockTranslateText).toHaveBeenCalledWith(
      ['Home'],
      'EN',
      'DE',
      expect.objectContaining({
        tagHandling: 'xml',
        ignoreTags: ['x'],
        splitSentences: '0',
        formality: 'prefer_more',
        modelType: 'quality_optimized',
      }),
    )
  })

  it('includes context string with Key: path per spec', async () => {
    mockTranslateText.mockResolvedValue([deeplResult('Startseite')])

    const adapter = new DeepLAdapter(defaultDeepLConfig, defaultTranslationConfig)
    await adapter.translateBatch({
      texts: [{ key: 'nav.home', value: 'Home', context: 'Navigation' }],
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
      texts: [{ key: 'a', value: '<x id="1">name</x>' }],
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
      texts: [{ key: 'a', value: 'Hello' }],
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
      texts: [{ key: 'a', value: 'Hello' }],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(mockTranslateText).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ glossaryId: 'glossary-123' }),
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
      texts: [{ key: 'nav.about', value: 'About' }],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(result.errors).toBeDefined()
    expect(result.errors!.length).toBeGreaterThan(0)
    expect(result.errors![0]!.error).toContain('quota exceeded')
    // Verify structure matches mockBatchResultWithErrors shape
    expect(result.errors![0]).toHaveProperty('key')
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
        texts: [{ key: 'a', value: 'Hello' }],
        sourceLocale: 'en',
        targetLocale: 'de',
      }),
    ).rejects.toThrow('quota exceeded')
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

  it('retries on failure with exponential backoff', async () => {
    vi.useFakeTimers()
    let callCount = 0
    mockTranslateText.mockImplementation(async () => {
      callCount++
      if (callCount <= 2) throw new Error('transient')
      return [deeplResult('Startseite')]
    })

    const adapter = new DeepLAdapter(defaultDeepLConfig, {
      ...defaultTranslationConfig,
      retries: 3,
    })
    const promise = adapter.translateBatch({
      texts: [{ key: 'a', value: 'Home' }],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    // 1st retry after 1s
    await vi.advanceTimersByTimeAsync(1000)
    // 2nd retry after 2s
    await vi.advanceTimersByTimeAsync(2000)

    const result = await promise
    expect(result.translations).toHaveLength(1)
    expect(callCount).toBe(3)
    vi.useRealTimers()
  })

  it('retries=0 fails immediately without retry', async () => {
    mockTranslateText.mockRejectedValue(new Error('fail'))

    const adapter = new DeepLAdapter(defaultDeepLConfig, {
      ...defaultTranslationConfig,
      retries: 0,
      failureMode: 'continue',
    })
    const result = await adapter.translateBatch({
      texts: [{ key: 'a', value: 'Home' }],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(result.errors).toHaveLength(1)
    expect(mockTranslateText).toHaveBeenCalledTimes(1)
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
        { key: 'a', value: 'A', context: 'ctx1' },
        { key: 'b', value: 'B', context: 'ctx2' },
        { key: 'c', value: 'C', context: 'ctx3' },
        { key: 'd', value: 'D', context: 'ctx4' },
      ],
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(maxConcurrent).toBeLessThanOrEqual(2)
    expect(mockTranslateText).toHaveBeenCalledTimes(4)
  })

  it('returns translations matching mockBatchResult shape', async () => {
    mockTranslateText.mockResolvedValue(
      mockBatchResult.translations.map((t) =>
        deeplResult(t.translatedValue, Math.ceil(mockBatchResult.billedCharacters! / mockBatchResult.translations.length)),
      ),
    )

    const adapter = new DeepLAdapter(defaultDeepLConfig, defaultTranslationConfig)
    const result = await adapter.translateBatch({
      texts: mockBatchResult.translations.map((t) => ({
        key: t.key,
        value: 'source',
      })),
      sourceLocale: 'en',
      targetLocale: 'de',
    })

    expect(result.translations).toHaveLength(mockBatchResult.translations.length)
    for (const translation of result.translations) {
      expect(translation).toHaveProperty('key')
      expect(translation).toHaveProperty('translatedValue')
    }
  })
})
