import type { LanguageModelV4CallOptions } from '@ai-sdk/provider'
import { generateText, NoObjectGeneratedError, Output } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AgentError } from '../../../../../src/adapters/ai/agent/errors.js'
import {
  type AgentRunner,
  type AgentRunRequest,
  type AgentRunResult,
  createAgentLanguageModel,
} from '../../../../../src/adapters/ai/agent/language-model.js'

const Schema = z.object({ items: z.array(z.object({ id: z.string(), text: z.string() })) })

function fakeRunner(result: Partial<AgentRunResult> = {}): AgentRunner & { requests: AgentRunRequest[] } {
  const requests: AgentRunRequest[] = []
  return {
    requests,
    preflight: vi.fn(async () => {}),
    run: vi.fn(async (request: AgentRunRequest): Promise<AgentRunResult> => {
      requests.push(request)
      return {
        text: JSON.stringify({ items: [{ id: '1', text: 'Hallo' }] }),
        usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 20 },
        finishReason: 'stop',
        rawFinishReason: 'stop',
        ...result,
      }
    }),
  }
}

function callOptions(overrides: Partial<LanguageModelV4CallOptions> = {}): LanguageModelV4CallOptions {
  return {
    prompt: [
      { role: 'system', content: 'Translate.' },
      { role: 'system', content: 'Keep placeholders.' },
      { role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] },
    ],
    responseFormat: { type: 'json', schema: { type: 'object' } },
    ...overrides,
  }
}

describe('AgentError', () => {
  it('carries kind and resetAt', () => {
    const error = new AgentError('plan-limit', 'limit reached', { resetAt: 1_700_000_000_000 })
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('AgentError')
    expect(error.kind).toBe('plan-limit')
    expect(error.resetAt).toBe(1_700_000_000_000)
    expect(new AgentError('auth', 'no login').resetAt).toBeUndefined()
  })
})

describe('createAgentLanguageModel', () => {
  it('exposes the v4 model shape', async () => {
    const model = createAgentLanguageModel('claude-code', 'claude-haiku-5-5', fakeRunner())
    expect(model.specificationVersion).toBe('v4')
    expect(model.provider).toBe('claude-code')
    expect(model.modelId).toBe('claude-haiku-5-5')
    expect(model.supportedUrls).toEqual({})
    await expect(model.doStream(callOptions())).rejects.toThrow(/streaming/)
  })

  it('maps call options to a run request', async () => {
    const runner = fakeRunner()
    const model = createAgentLanguageModel('codex', 'gpt-6-luna', runner)
    const controller = new AbortController()
    await model.doGenerate(callOptions({ reasoning: 'low', abortSignal: controller.signal }))
    expect(runner.requests).toEqual([
      {
        instructions: 'Translate.\nKeep placeholders.',
        prompt: 'first\nsecond',
        jsonSchema: { type: 'object' },
        model: 'gpt-6-luna',
        reasoning: 'low',
        abortSignal: controller.signal,
      },
    ])
  })

  it('omits the model when none is configured and defaults reasoning', async () => {
    const runner = fakeRunner()
    const model = createAgentLanguageModel('codex', undefined, runner)
    await model.doGenerate(callOptions())
    expect(runner.requests[0]).not.toHaveProperty('model')
    expect(runner.requests[0]?.reasoning).toBe('provider-default')
  })

  it('rejects non-JSON response formats', async () => {
    const runner = fakeRunner()
    const model = createAgentLanguageModel('codex', undefined, runner)
    await expect(model.doGenerate(callOptions({ responseFormat: { type: 'text' } }))).rejects.toThrow(/JSON/)
    await expect(model.doGenerate(callOptions({ responseFormat: undefined }))).rejects.toThrow(/JSON/)
    expect(runner.run).not.toHaveBeenCalled()
  })

  it('maps the run result to content, usage and metadata', async () => {
    const model = createAgentLanguageModel(
      'claude-code',
      'claude-haiku-5-5',
      fakeRunner({ modelId: 'claude-haiku-5-5-20261001', listPriceUsd: 0.0012 }),
    )
    const result = await model.doGenerate(callOptions())
    expect(result).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ items: [{ id: '1', text: 'Hallo' }] }) }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 120, noCache: undefined, cacheRead: 20, cacheWrite: undefined },
        outputTokens: { total: 30, text: 30, reasoning: undefined },
      },
      warnings: [],
      response: { modelId: 'claude-haiku-5-5-20261001' },
      providerMetadata: { lexaflow: { listPriceUsd: 0.0012, usageObservations: [{ modelId: 'claude-haiku-5-5-20261001', inputTokens: 120, outputTokens: 30, cacheReadTokens: 20, listPriceUsd: 0.0012 }] } },
    })
  })

  it('keeps the SDK model fallback distinct from observed identity and absent cache measurements', async () => {
    const model = createAgentLanguageModel('codex', 'gpt-6-luna', fakeRunner({ usage: { inputTokens: 5, outputTokens: 2 } }))
    const result = await model.doGenerate(callOptions())
    expect(result.response?.modelId).toBe('gpt-6-luna')
    expect(result.providerMetadata).toEqual({ lexaflow: { usageObservations: [{ inputTokens: 5, outputTokens: 2, cacheReadTokens: null }] } })
    expect(result.usage.inputTokens).toMatchObject({ total: 5, noCache: undefined, cacheRead: undefined })
  })

  it('preserves nullable components in native usage and JSON metadata', async () => {
    const result = await createAgentLanguageModel('codex', 'requested', fakeRunner({ usage: { inputTokens: null, outputTokens: 0, cacheReadTokens: null } })).doGenerate(callOptions())
    expect(result.usage.inputTokens).toMatchObject({ total: undefined, noCache: undefined, cacheRead: undefined })
    expect(result.usage.outputTokens.total).toBe(0)
    expect(result.providerMetadata).toEqual({ lexaflow: { usageObservations: [{ inputTokens: null, outputTokens: 0, cacheReadTokens: null }] } })
  })

  it('preserves invalid-output measurements and every model instead of synthesizing zero', async () => {
    const observations = [
      { modelId: 'actual-a', inputTokens: 5, outputTokens: 3, cacheReadTokens: 0, listPriceUsd: 0.02 },
      { modelId: 'actual-b', inputTokens: null, outputTokens: 2, cacheReadTokens: 0, listPriceUsd: 0.01 },
    ]
    const model = createAgentLanguageModel('claude-code', 'requested', {
      preflight: async () => {},
      async run() { throw new AgentError('invalid-output', 'invalid', { observations }) },
    })
    const result = await model.doGenerate(callOptions())
    expect(result.finishReason).toEqual({ unified: 'error', raw: 'invalid-output' })
    expect(result.usage.inputTokens.total).toBeUndefined()
    expect(result.usage.outputTokens.total).toBe(5)
    expect(result.providerMetadata).toEqual({ lexaflow: { listPriceUsd: 0.03, usageObservations: observations } })
  })

  it('maps independently measured input components without treating cache writes as uncached input', async () => {
    const observations = [{ modelId: 'actual', inputTokens: 25, outputTokens: 3, cacheReadTokens: 10, noCacheTokens: 5, cacheWriteTokens: 10 }]
    const result = await createAgentLanguageModel('claude-code', undefined, fakeRunner({
      usage: { inputTokens: 25, outputTokens: 3, cacheReadTokens: 10 }, observations,
    })).doGenerate(callOptions())
    expect(result.usage.inputTokens).toEqual({ total: 25, noCache: 5, cacheRead: 10, cacheWrite: 10 })
    expect(result.providerMetadata).toEqual({ lexaflow: { usageObservations: observations } })
  })

  it('propagates runner errors unchanged', async () => {
    const error = new AgentError('auth', 'not logged in')
    const runner: AgentRunner = { preflight: async () => {}, run: async () => Promise.reject(error) }
    const model = createAgentLanguageModel('codex', undefined, runner)
    await expect(model.doGenerate(callOptions())).rejects.toBe(error)
  })

  it.each(['length', 'interrupted', 'error', 'content-filter', 'other'] as const)('preserves %s for valid-looking JSON', async finishReason => {
    const model = createAgentLanguageModel('codex', undefined, fakeRunner({ finishReason, rawFinishReason: 'native-status' }))
    const result = await model.doGenerate(callOptions())
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify({ items: [{ id: '1', text: 'Hallo' }] }) }])
    expect(result.finishReason).toEqual({ unified: finishReason, raw: 'native-status' })
  })

  it('does not fabricate completion when an untyped runner omits metadata', async () => {
    const runner = fakeRunner()
    const model = createAgentLanguageModel('codex', undefined, {
      preflight: runner.preflight,
      async run(request) {
        const result = await runner.run(request)
        Reflect.deleteProperty(result, 'finishReason')
        Reflect.deleteProperty(result, 'rawFinishReason')
        return result
      },
    })
    expect((await model.doGenerate(callOptions())).finishReason).toEqual({ unified: 'interrupted', raw: undefined })
  })

  it('marks invalid structured output as an error rather than completion', async () => {
    const model = createAgentLanguageModel('claude-code', undefined, {
      preflight: async () => {},
      run: async () => { throw new AgentError('invalid-output', 'no structured output') },
    })
    const result = await model.doGenerate(callOptions())
    expect(result.finishReason).toEqual({ unified: 'error', raw: 'invalid-output' })
    expect(result.content).toEqual([{ type: 'text', text: '' }])
    expect(result.usage.inputTokens.total).toBeUndefined()
    expect(result.usage.outputTokens.total).toBeUndefined()
    expect(result.providerMetadata).toEqual({ lexaflow: { usageObservations: [{ inputTokens: null, outputTokens: null, cacheReadTokens: null }] } })
  })
})

describe('generateText over an agent model', () => {
  it('returns the parsed object and usage', async () => {
    const runner = fakeRunner({ modelId: 'claude-haiku-5-5' })
    const result = await generateText({
      model: createAgentLanguageModel('claude-code', undefined, runner),
      instructions: 'You are a translation engine.',
      prompt: '{"items":[{"id":"1","text":"Hello"}]}',
      reasoning: 'low',
      maxRetries: 0,
      output: Output.object({ schema: Schema }),
    })
    expect(result.output).toEqual({ items: [{ id: '1', text: 'Hallo' }] })
    expect(result.usage.inputTokens).toBe(120)
    expect(result.usage.outputTokens).toBe(30)
    expect(result.usage.inputTokenDetails.cacheReadTokens).toBe(20)
    expect(result.response.modelId).toBe('claude-haiku-5-5')
    expect(runner.requests[0]).toMatchObject({
      instructions: 'You are a translation engine.',
      prompt: '{"items":[{"id":"1","text":"Hello"}]}',
      reasoning: 'low',
    })
    expect(runner.requests[0]?.jsonSchema).toMatchObject({ type: 'object' })
  })

  it('preserves an error finish when the runner reports invalid output', async () => {
    const runner: AgentRunner = {
      preflight: async () => {},
      run: async () => Promise.reject(new AgentError('invalid-output', 'no structured output')),
    }
    const result = await generateText({
      model: createAgentLanguageModel('claude-code', undefined, runner),
      prompt: 'x',
      maxRetries: 0,
      output: Output.object({ schema: Schema }),
    })
    expect(result.finishReason).toBe('error')
    expect(result.rawFinishReason).toBe('invalid-output')
  })

  it('keeps native metadata observable before a typed structured-output parsing failure', async () => {
    const observations = [{ modelId: 'actual', inputTokens: null, outputTokens: 0, cacheReadTokens: null, noCacheTokens: 5, cacheWriteTokens: null }]
    const observed: unknown[] = []
    const promise = generateText({
      model: createAgentLanguageModel('claude-code', undefined, fakeRunner({ text: 'not json', usage: { inputTokens: null, outputTokens: 0, cacheReadTokens: null }, observations })),
      prompt: 'x', maxRetries: 0, output: Output.object({ schema: Schema }),
      onEnd(result) { observed.push(result.providerMetadata) },
    })
    await expect(promise).rejects.toSatisfy(error => NoObjectGeneratedError.isInstance(error) && error.usage?.inputTokens === undefined && error.usage?.outputTokens === 0)
    expect(observed).toEqual([{ lexaflow: { usageObservations: observations } }])
  })

  it('raises NoObjectGeneratedError for text that is not valid JSON', async () => {
    const promise = generateText({
      model: createAgentLanguageModel('codex', undefined, fakeRunner({ text: 'not json' })),
      prompt: 'x',
      maxRetries: 0,
      output: Output.object({ schema: Schema }),
    })
    await expect(promise).rejects.toSatisfy(error => NoObjectGeneratedError.isInstance(error))
  })
})
