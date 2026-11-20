import { MockLanguageModelV4 } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import { AiAdapter } from '../../../../src/adapters/ai/adapter.js'
import { estimateAiRequest } from '../../../../src/adapters/ai/estimate.js'
import { cacheMinimumTokens, cachedPrefixTokens, cachesPrefix, PROMPT_CACHE_TTL_MS, PromptCacheWarmup } from '../../../../src/adapters/ai/prompt-cache.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'
import { priceLookup } from '../../../../src/adapters/ai/usage.js'
import type { TranslateBatchRequest } from '../../../../src/types/adapter.js'
import type { AiConfig } from '../../../../src/types/config.js'
import { translationConfig } from '../../../support/config.js'

const recorded = vi.hoisted((): number[] => [])

vi.mock('../../../../src/adapters/ai/rate-limit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/adapters/ai/rate-limit.js')>()
  return {
    ...actual,
    createRateLimiter: (...args: Parameters<typeof actual.createRateLimiter>) => {
      const limiter = actual.createRateLimiter(...args)
      return { ...limiter, record: (tokens: number, reservation?: Parameters<typeof limiter.record>[1]) => {
        recorded.push(tokens)
        limiter.record(tokens, reservation)
      } }
    },
  }
})

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function config(provider: 'anthropic' | 'google', overrides: Record<string, unknown> = {}): AiConfig {
  return AiConfigSchema.parse({ provider, apiKey: 'not-a-real-key', tier: 'paid', model: 'claude-sonnet-5-5', review: false, batchSize: 2, ...overrides })
}

function request(count: number): TranslateBatchRequest {
  return {
    sourceLocale: 'en',
    targetLocale: 'fr',
    texts: Array.from({ length: count }, (_, index) => ({ id: `app::book${index}`, key: `book${index}`, value: `Return book ${index}`, context: `Library shelf ${index}` })),
  }
}

/** Answers each request after `gate` and records the system message and the start order */
function recordingModel(gate?: Promise<void>) {
  const calls: Array<{ system: unknown; started: number }> = []
  let started = 0
  const model = new MockLanguageModelV4({
    provider: 'anthropic.messages',
    modelId: 'claude-sonnet-5-5',
    doGenerate: async (options) => {
      const call = { system: options.prompt.find(message => message.role === 'system'), started: ++started }
      calls.push(call)
      if (call.started === 1) await gate
      const payload: unknown = JSON.parse(options.prompt.filter(message => message.role === 'user')
        .flatMap(message => message.content).flatMap(part => part.type === 'text' ? [part.text] : []).join(''))
      const ids = typeof payload === 'object' && payload !== null && 'items' in payload && Array.isArray(payload.items)
        ? payload.items.map((_item: unknown, index: number) => String(index + 1))
        : []
      return {
        content: [{ type: 'text', text: JSON.stringify({ items: ids.map(id => ({ id, text: `Rendre le livre ${id}` })) }) }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 2000, noCache: 200, cacheRead: call.started === 1 ? 0 : 1800, cacheWrite: call.started === 1 ? 1800 : 0 },
          outputTokens: { total: 20, text: 20, reasoning: 0 },
          raw: { cache_creation: { ephemeral_5m_input_tokens: call.started === 1 ? 1800 : 0, ephemeral_1h_input_tokens: 0 } },
        },
        response: { modelId: 'claude-sonnet-5-5' },
        warnings: [],
      }
    },
  })
  return { model, calls }
}

describe('prompt cache minimums', () => {
  it('knows the minimum cacheable prefix per model', () => {
    expect(cacheMinimumTokens('claude-haiku-5-5')).toBe(512)
    expect(cacheMinimumTokens('claude-sonnet-5-5')).toBe(512)
    expect(cacheMinimumTokens('claude-opus-5-5')).toBe(512)
    expect(cacheMinimumTokens('claude-sonnet-5')).toBe(1024)
    expect(cacheMinimumTokens('claude-opus-5')).toBe(512)
    expect(cacheMinimumTokens('claude-fable-5-2')).toBe(512)
    expect(cacheMinimumTokens('claude-sonnet-4-6')).toBe(1024)
    expect(cacheMinimumTokens('claude-sonnet-4-5')).toBe(1024)
    expect(cacheMinimumTokens('claude-opus-4-1')).toBe(1024)
    expect(cacheMinimumTokens('claude-haiku-3-5')).toBe(2048)
    expect(cacheMinimumTokens('claude-opus-4-8')).toBe(1024)
    expect(cacheMinimumTokens('claude-opus-4-7')).toBe(2048)
    expect(cacheMinimumTokens('claude-haiku-4-5')).toBe(4096)
    expect(cacheMinimumTokens('claude-opus-4-6')).toBe(4096)
    expect(cacheMinimumTokens('some-future-model')).toBeUndefined()
  })

  it('marks only prefixes that reach the minimum, counting the request overhead', () => {
    expect(cachedPrefixTokens(400, { inputTokenFactor: 1.08, requestOverheadTokens: 1300 })).toBe(1732)
    expect(cachesPrefix('claude-haiku-4-5', 1732)).toBe(false)
    expect(cachesPrefix('claude-haiku-5-5', 1732)).toBe(true)
    expect(cachesPrefix('some-future-model', 10)).toBe(true)
  })
})

describe('PromptCacheWarmup', () => {
  it('sends the first request of a prefix alone and the rest after its answer', async () => {
    const warmup = new PromptCacheWarmup()
    const first = deferred()
    const order: string[] = []
    const runs = [
      warmup.run('recipe', async () => { order.push('first start'); await first.promise; order.push('first end') }),
      warmup.run('recipe', async () => { order.push('second') }),
      warmup.run('recipe', async () => { order.push('third') }),
      warmup.run('library', async () => { order.push('other prefix') }),
    ]
    await Promise.resolve()
    expect(order).toEqual(['first start', 'other prefix'])
    first.resolve()
    await Promise.all(runs)
    expect(order).toEqual(['first start', 'other prefix', 'first end', 'second', 'third'])
    expect(warmup.isWarm('recipe')).toBe(true)
  })

  it('lets the next request write the prefix when the first fails', async () => {
    const warmup = new PromptCacheWarmup()
    const order: string[] = []
    const failing = warmup.run('recipe', async () => { order.push('failed'); throw new Error('boom') })
    const next = warmup.run('recipe', async () => { order.push('writes') })
    const after = warmup.run('recipe', async () => { order.push('reads') })
    await expect(failing).rejects.toThrow('boom')
    await Promise.all([next, after])
    expect(order).toEqual(['failed', 'writes', 'reads'])
  })

  it('counts the TTL from the start of the last request', async () => {
    let now = 0
    const warmup = new PromptCacheWarmup(() => now)
    await warmup.run('recipe', async () => { now += 60_000 })
    now = PROMPT_CACHE_TTL_MS - 1
    expect(warmup.isWarm('recipe')).toBe(true)
    await warmup.run('recipe', async () => { now += 60_000 })
    now = 2 * PROMPT_CACHE_TTL_MS - 2
    expect(warmup.isWarm('recipe')).toBe(true)
    now += 1
    expect(warmup.isWarm('recipe')).toBe(false)
  })

  it('stops waiting for a first request that never answers after the bound', async () => {
    vi.useFakeTimers()
    try {
      const warmup = new PromptCacheWarmup(Date.now, 120_000)
      const order: string[] = []
      void warmup.run('recipe', () => new Promise<void>(() => { order.push('hung') }))
      const second = warmup.run('recipe', async () => { order.push('second') })
      const third = warmup.run('recipe', async () => { order.push('third') })
      await vi.advanceTimersByTimeAsync(119_999)
      expect(order).toEqual(['hung'])
      await vi.advanceTimersByTimeAsync(1)
      await Promise.all([second, third])
      expect(order).toEqual(['hung', 'second', 'third'])
      expect(warmup.isWarm('recipe')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('AiAdapter prompt caching', () => {
  it('marks the instructions as a cached prefix and fans out after the first answer', async () => {
    const gate = deferred()
    const { model, calls } = recordingModel(gate.promise)
    recorded.length = 0
    const adapter = new AiAdapter(config('anthropic'), translationConfig({ concurrency: 4, retries: 0, failureMode: 'continue' }), { model })
    const running = adapter.translateBatch(request(6))
    for (let turn = 0; turn < 1000 && calls.length === 0; turn++) await new Promise(resolve => setImmediate(resolve))
    for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve))
    expect(calls).toHaveLength(1)
    gate.resolve()
    const result = await running
    expect(calls).toHaveLength(3)
    expect(calls[0]!.system).toMatchObject({ role: 'system', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } })
    expect(result.translations).toHaveLength(6)
    expect(result.usage?.attempts?.flatMap(attempt => attempt.observations.map(row => [row.cacheWriteTokens, row.cacheReadTokens])))
      .toEqual([[1800, 0], [0, 1800], [0, 1800]])
    // cache reads do not count toward the input token limit
    expect(recorded).toEqual([2020, 220, 220])
  })

  it('prices cache writes and reads from the usage fields', async () => {
    const { model } = recordingModel()
    const adapter = new AiAdapter(config('anthropic'), translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model })
    const result = await adapter.translateBatch(request(4))
    // claude-sonnet-5-5: input $2, cache write $2.50, cache read $0.10, output $10 per MTok
    const write = (200 * 2 + 1800 * 2.5 + 20 * 10) / 1_000_000
    const read = (200 * 2 + 1800 * 0.1 + 20 * 10) / 1_000_000
    expect(result.usage?.paidEquivalentUsd).toBeCloseTo(write + read, 10)
  })

  it('sends the only request of a prefix without a marker', async () => {
    const { model, calls } = recordingModel()
    const adapter = new AiAdapter(config('anthropic'), translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model })
    await adapter.translateBatch(request(2))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.system).toEqual(expect.not.objectContaining({ providerOptions: expect.anything() }))
    const estimate = await estimateAiRequest(request(2), { config: config('anthropic'), model: 'claude-sonnet-5-5', priceLookup })
    expect(estimate.cacheReadTokens).toBeUndefined()
  })

  it('marks a prefix an earlier call sent within the cache TTL: the next locale with the same instructions reads it', async () => {
    const { model, calls } = recordingModel()
    let now = Date.parse('2026-11-20T10:00:00.000Z')
    const adapter = new AiAdapter(config('anthropic'), translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), {
      model, clock: { now: () => now, sleep: async () => {} },
    })
    const marked = expect.objectContaining({ providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } })
    const plain = expect.not.objectContaining({ providerOptions: expect.anything() })
    await adapter.translateBatch({ ...request(2), targetLocale: 'fr' })
    now += PROMPT_CACHE_TTL_MS - 1
    await adapter.translateBatch({ ...request(2), targetLocale: 'de' })
    now += PROMPT_CACHE_TTL_MS + 1
    await adapter.translateBatch({ ...request(2), targetLocale: 'pl' })
    expect(calls.map(call => call.system)).toEqual([plain, marked, plain])
  })

  it('sends plain instructions with promptCache off and for other providers', async () => {
    for (const [provider, overrides] of [['anthropic', { promptCache: false }], ['google', { model: 'gemini-3.6-flash' }]] as const) {
      const { model, calls } = recordingModel()
      const adapter = new AiAdapter(config(provider, overrides), translationConfig({ concurrency: 2, retries: 0, failureMode: 'continue' }), { model })
      await adapter.translateBatch(request(4))
      expect(calls.map(call => call.system)).toEqual([
        expect.not.objectContaining({ providerOptions: expect.anything() }),
        expect.not.objectContaining({ providerOptions: expect.anything() }),
      ])
    }
  })
})

describe('estimate with prompt caching', () => {
  it('writes each prefix once and reads it in later requests', async () => {
    const cached = await estimateAiRequest(request(10), { config: config('anthropic'), model: 'claude-sonnet-5-5', priceLookup })
    const plain = await estimateAiRequest(request(10), { config: config('anthropic', { promptCache: false }), model: 'claude-sonnet-5-5', priceLookup })
    expect(cached.requests).toBe(5)
    expect(cached.inputTokens).toBe(plain.inputTokens)
    expect(plain.cacheReadTokens).toBeUndefined()
    const prefix = (cached.cacheReadTokens ?? 0) / 4
    // scaled instructions plus the 300 token request overhead
    expect(prefix).toBeGreaterThan(300)
    // one write at 1.25x and four reads at 0.05x instead of five full-price prefixes
    const saved = prefix * (5 * 2 - (2.5 + 4 * 0.1)) / 1_000_000
    expect((plain.paidEquivalentUsd ?? 0) - (cached.paidEquivalentUsd ?? 0)).toBeCloseTo(saved, 10)
  })

  it('assumes no caching for a model whose minimum is unknown', async () => {
    const estimate = await estimateAiRequest(request(4), { config: config('anthropic', { model: 'some-future-model' }), model: 'some-future-model', priceLookup: () => 1 })
    expect(estimate.cacheReadTokens).toBeUndefined()
  })
})
