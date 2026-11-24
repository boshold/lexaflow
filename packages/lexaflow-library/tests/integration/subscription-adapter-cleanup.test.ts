import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createEngine } from '../../src/index.js'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { createAgentLanguageModel, type AgentRunner, type AgentRunResult } from '../../src/adapters/ai/agent/language-model.js'
import { createSubscriptionDefinition } from '../../src/adapters/ai/providers/subscription.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { observeUsageError } from '../../src/adapters/ai/usage.js'
import { ExecutionCleanupError, ExecutionStoppedError } from '../../src/core/execution-control.js'
import { getErrorUsage } from '../../src/core/usage.js'
import { translationConfig } from '../support/config.js'

function adapterFor(runner: AgentRunner) {
  const model = createAgentLanguageModel('codex', undefined, runner)
  const { meta } = createSubscriptionDefinition('codex', runner, 'none')
  return new AiAdapter(AiConfigSchema.parse({ provider: 'codex', review: false }),
    translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model, reviewModel: model, meta })
}

function fixture(resultAfterAbort?: AgentRunResult) {
  const entered = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const cleanup = Promise.withResolvers<void>()
  const runner: AgentRunner = {
    preflight: async () => {},
    async run(request) {
      entered.resolve()
      await new Promise<void>(resolve => {
        const onAbort = () => { aborted.resolve(); resolve() }
        if (request.abortSignal?.aborted) onAbort()
        else request.abortSignal?.addEventListener('abort', onAbort, { once: true })
      })
      await cleanup.promise
      if (resultAfterAbort !== undefined) return resultAfterAbort
      throw observeUsageError(new ExecutionStoppedError('CANCELLED'), [
        { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2 },
        { inputTokens: null, outputTokens: null, cacheReadTokens: null },
      ])
    },
  }
  return { adapter: adapterFor(runner), entered, aborted, cleanup }
}

describe('public subscription adapter cleanup', () => {
  it('retains a measured native success arriving after the SDK abort race', async () => {
    const f = fixture({ text: '{"items":[{"id":"1","text":"Hallo"}]}', finishReason: 'stop',
      usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2 }, listPriceUsd: 0.2 })
    const caller = new AbortController()
    const pending = f.adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'de', signal: caller.signal,
      shutdownTimeoutMs: 1000, texts: [{ id: 'hello', key: 'hello', value: 'Hello' }] }).catch((error: unknown) => error)
    try {
      await f.entered.promise
      caller.abort()
      await f.aborted.promise
      f.cleanup.resolve()
      const error = await pending
      expect(error).toBeInstanceOf(ExecutionStoppedError)
      expect(getErrorUsage(error)).toMatchObject({ requests: 1, inputTokens: 7, outputTokens: 3,
        cacheReadTokens: 2, costUsd: 0, paidEquivalentUsd: 0.2 })
      expect(getErrorUsage(error)?.attempts?.[0]?.observations).toHaveLength(1)
    } finally { f.cleanup.resolve(); await pending }
  })

  it('retains observations exposed during cleanup in the public grouped result', async () => {
    const f = fixture()
    const cwd = await mkdtemp(resolve('.subscription-cleanup-'))
    try {
      await writeFile(join(cwd, 'source.json'), '{"hello":"Hello"}')
      const engine = createEngine({ sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'],
        outputDir: 'out', outputFormat: 'vue-i18n', adapter: f.adapter }, { cwd })
      const caller = new AbortController()
      const pending = engine.translate({ signal: caller.signal, shutdownTimeoutMs: 1000 })
      await f.entered.promise
      caller.abort()
      await f.aborted.promise
      f.cleanup.resolve()
      const result = await pending
      expect(result).toMatchObject({ cancelled: true, translated: 0, pending: 1, failed: 0,
        usage: { total: { requests: 1, inputTokens: null, outputTokens: null, costUsd: 0 } } })
      expect(result.usage?.total.attempts?.[0]?.observations).toMatchObject([
        { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2 },
        { inputTokens: null, outputTokens: null },
      ])
    } finally { f.cleanup.resolve(); await rm(cwd, { recursive: true, force: true }) }
  })

  it('counts normally propagated native error observations once', async () => {
    const adapter = adapterFor({ preflight: async () => {}, run: async () => {
      throw observeUsageError(new Error('fixture failure'), [{ inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, noCacheTokens: 5, cacheWriteTokens: 0 }])
    } })
    const result = await adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'de',
      texts: [{ id: 'hello', key: 'hello', value: 'Hello' }] })
    expect(result.usage).toMatchObject({ requests: 1, inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, costUsd: 0 })
    expect(result.usage?.attempts).toHaveLength(1)
    expect(result.usage?.attempts?.[0]?.observations).toHaveLength(1)
  })

  it.each(['translation', 'review'] as const)('retains %s cleanup beyond nested SDK cancellation races', async operation => {
    const f = fixture()
    const caller = new AbortController()
    const request = { sourceLocale: 'en', targetLocale: 'de', signal: caller.signal, shutdownTimeoutMs: 1000 }
    let settled = false
    const pending = (operation === 'translation'
      ? f.adapter.translateBatch({ ...request, texts: [{ id: 'hello', key: 'hello', value: 'Hello' }] })
      : f.adapter.review({ ...request, texts: [{ id: 'hello', key: 'hello', value: 'Hello', translation: 'Hallo', flags: ['unchanged'] }] }))
      .catch((error: unknown) => { settled = true; return error })
    try {
      await f.entered.promise
      caller.abort()
      await f.aborted.promise
      expect(settled).toBe(false)
      f.cleanup.resolve()
      const error = await pending
      expect(error).toBeInstanceOf(ExecutionStoppedError)
      expect(getErrorUsage(error)).toMatchObject({ requests: 1, inputTokens: null, outputTokens: null, costUsd: 0 })
      expect(getErrorUsage(error)?.attempts?.[0]?.observations).toMatchObject([
        { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2 },
        { inputTokens: null, outputTokens: null },
      ])
    } finally { f.cleanup.resolve(); await pending }
  })

  it('retains measured usage and the native cleanup failure after the SDK aborts', async () => {
    const f = fixture()
    const caller = new AbortController()
    const pending = f.adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'de', signal: caller.signal,
      shutdownTimeoutMs: 1000, texts: [{ id: 'hello', key: 'hello', value: 'Hello' }] }).catch((error: unknown) => error)
    await f.entered.promise
    caller.abort()
    await f.aborted.promise
    f.cleanup.reject(observeUsageError(new ExecutionCleanupError(), [{ inputTokens: 7, outputTokens: 3 }]))
    const error = await pending
    expect(error).toBeInstanceOf(ExecutionCleanupError)
    expect(getErrorUsage(error)).toMatchObject({ requests: 1, inputTokens: 7, outputTokens: 3, costUsd: 0 })
  })

  it('reports failed cleanup rather than successful cancellation when a subscription never drains', async () => {
    const f = fixture()
    const caller = new AbortController()
    const pending = f.adapter.translateBatch({ sourceLocale: 'en', targetLocale: 'de', signal: caller.signal,
      shutdownTimeoutMs: 20, texts: [{ id: 'hello', key: 'hello', value: 'Hello' }] }).catch((error: unknown) => error)
    try {
      await f.entered.promise
      caller.abort()
      await f.aborted.promise
      const error = await pending
      expect(error).toBeInstanceOf(ExecutionCleanupError)
      expect(getErrorUsage(error)).toMatchObject({ requests: 1, inputTokens: null, outputTokens: null, costUsd: 0 })
    } finally { f.cleanup.resolve(); await pending }
  })
})
