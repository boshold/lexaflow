import { RetryError, type LanguageModel } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { AgentError, type AgentErrorKind } from '../../../../src/adapters/ai/agent/errors.js'
import { PROVIDER_INFO } from '../../../../src/adapters/ai/provider-info.js'
import { getProviderDefinition, resolveProvider } from '../../../../src/adapters/ai/providers/index.js'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'

const runners = vi.hoisted(() => {
  function fake() {
    return {
      preflight: vi.fn(async () => {}),
      run: vi.fn(async () => ({ text: '{"items":[]}', finishReason: 'stop' as const, usage: { inputTokens: 1, outputTokens: 1 } })),
    }
  }
  return { claude: fake(), codex: fake() }
})

vi.mock('../../../../src/adapters/ai/agent/claude-code.js', () => ({ createClaudeCodeRunner: () => runners.claude }))
vi.mock('../../../../src/adapters/ai/agent/codex.js', () => ({ createCodexRunner: () => runners.codex }))

function modelObject(model: LanguageModel): Exclude<LanguageModel, string> {
  if (typeof model === 'string') throw new Error('expected a model object')
  return model
}

const KINDS: AgentErrorKind[] = [
  'sdk-missing',
  'cli-missing',
  'auth',
  'model',
  'plan-limit',
  'transient',
  'invalid-output',
  'tool-use',
]

describe.each([
  ['claude-code', runners.claude, 'claude-haiku-5-5'],
  ['codex', runners.codex, 'gpt-6-luna'],
] as const)('%s provider', (provider, runner, defaultModel) => {
  const { meta } = getProviderDefinition(provider)

  it('creates agent models synchronously with the default or configured model', () => {
    const resolved = modelObject(resolveProvider(AiConfigSchema.parse({ provider })).model)
    expect(resolved.provider).toBe(provider)
    expect(resolved.modelId).toBe(defaultModel)
    expect(resolved.specificationVersion).toBe('v4')
    const configured = resolveProvider(AiConfigSchema.parse({ provider, model: 'custom', reviewModel: 'review' }))
    expect(modelObject(configured.model).modelId).toBe('custom')
    expect(modelObject(configured.reviewModel).modelId).toBe('review')
  })

  it('passes the default model to the runner when none is configured', async () => {
    runner.run.mockClear()
    const model = modelObject(resolveProvider(AiConfigSchema.parse({ provider })).model)
    await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
      responseFormat: { type: 'json', schema: { type: 'object' } },
    })
    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({ model: defaultModel }))
  })

  it('delegates preflight to the runner', async () => {
    runner.preflight.mockClear()
    await meta.preflight?.()
    expect(runner.preflight).toHaveBeenCalledOnce()
  })

  it('reports effectively unlimited, finite limits', () => {
    expect(meta.limits('paid', defaultModel)).toEqual({ rpm: Number.MAX_SAFE_INTEGER, tpm: Number.MAX_SAFE_INTEGER })
  })

  it.each(KINDS)('classifies AgentError %s', kind => {
    const error = new AgentError(kind, `failure ${kind}`)
    const fatal = ['auth', 'model', 'sdk-missing', 'cli-missing', 'tool-use'].includes(kind)
    expect(meta.classifyFatal(error)).toBe(fatal ? kind : undefined)
    expect(meta.isDailyQuotaError(error)).toBe(kind === 'plan-limit')
    expect(meta.shouldRetry?.(error)).toBe(kind === 'transient')
  })

  it('unwraps RetryError', () => {
    const error = new RetryError({ message: 'x', reason: 'maxRetriesExceeded', errors: [new AgentError('auth', 'no login')] })
    expect(meta.classifyFatal(error)).toBe('auth')
  })

  it('leaves non-agent errors to the default retry logic', () => {
    expect(meta.shouldRetry?.(new Error('network'))).toBeUndefined()
    expect(meta.classifyFatal(new Error('x'))).toBeUndefined()
    expect(meta.isDailyQuotaError(new Error('x'))).toBe(false)
    expect(meta.dailyQuota(new Error('x'), 0)).toBeUndefined()
  })

  it('maps plan-limit to a daily quota stop with the reset time', () => {
    const stop = meta.dailyQuota(new AgentError('plan-limit', 'five_hour', { resetAt: 1_800_000_000_000 }), 0)
    expect(stop).toEqual({ message: expect.stringContaining('plan limit'), exhaustedUntil: 1_800_000_000_000 })
    const withoutReset = meta.dailyQuota(new AgentError('plan-limit', 'limit'), 0)
    expect(withoutReset).toBeDefined()
    expect(withoutReset).not.toHaveProperty('exhaustedUntil')
  })

  it('exposes the agent error message as the error body', () => {
    expect(meta.parseErrorBody(new AgentError('auth', 'not logged in'))).toEqual({ message: 'not logged in' })
    expect(meta.retryAfterMs(new AgentError('transient', 'x'))).toBeUndefined()
    expect(meta.providerOptions({ instructionsHash: 'h' })).toEqual({})
  })
})

describe('subscription provider info', () => {
  it('describes claude-code', () => {
    expect(PROVIDER_INFO['claude-code']).toMatchObject({
      kind: 'subscription',
      label: 'Claude subscription',
      sdkPackage: '@anthropic-ai/claude-agent-sdk',
      pricingProviderId: 'anthropic',
      maxConcurrency: 2,
      defaultModel: 'claude-haiku-5-5',
      requestOverheadTokens: 1300,
    })
    expect(PROVIDER_INFO['claude-code']).not.toHaveProperty('apiKeyEnv')
    expect(getProviderDefinition('claude-code').meta.minReasoning('claude-haiku-5-5')).toBe('low')
  })

  it('describes codex', () => {
    expect(PROVIDER_INFO.codex).toMatchObject({
      kind: 'subscription',
      label: 'ChatGPT subscription',
      sdkPackage: '@openai/codex-sdk',
      pricingProviderId: 'openai',
      maxConcurrency: 2,
      defaultBatchSize: 80,
      defaultModel: 'gpt-6-luna',
      requestOverheadTokens: 12000,
    })
    expect(PROVIDER_INFO.codex).not.toHaveProperty('apiKeyEnv')
  })

  it('accepts both providers in the resolved config schema', () => {
    expect(AiConfigSchema.parse({ provider: 'claude-code' }).provider).toBe('claude-code')
    expect(AiConfigSchema.parse({ provider: 'codex' }).provider).toBe('codex')
  })
})
