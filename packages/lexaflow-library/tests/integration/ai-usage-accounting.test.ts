import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { MockLanguageModelV4 } from 'ai/test'
import { describe, expect, it } from 'vitest'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'
import { getErrorUsage } from '../../src/core/usage.js'
import { ExecutionStoppedError } from '../../src/core/execution-control.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { translationConfig } from '../support/config.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('operation usage accounting', () => {
  it('retains previous locales and a dispatched cancelled attempt through the public grouped result', async () => {
    const cwd = await mkdtemp(resolve('.usage-cancel-'))
    try {
      await writeFile(join(cwd, 'source.json'), JSON.stringify({ hello: 'Hello' }))
      const entered = deferred<void>()
      let calls = 0
      const model = new MockLanguageModelV4({ doGenerate: async () => {
        if (++calls === 2) { entered.resolve(); return new Promise<never>(() => {}) }
        return {
          content: [{ type: 'text', text: JSON.stringify({ items: [{ id: '1', text: 'Hallo' }] }) }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }, warnings: [],
        }
      } })
      const ai = AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'fixture', review: false })
      const adapter = new AiAdapter(ai, translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model })
      adapter.checkStatus = async () => ({ available: true })
      const controller = new AbortController()
      const pending = runGroupedPipeline({ cwd, config: { sourceLocale: 'en', targetLocales: ['de', 'fr'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'ai', ai },
        adapter, sources: [{ file: 'source.json', namespace: '' }] }, { signal: controller.signal })
      await entered.promise
      controller.abort()
      const result = await pending
      expect(result).toMatchObject({ cancelled: true, translated: 1, pending: 1, failed: 0 })
      expect(result.usage?.perLocale.de).toMatchObject({ requests: 1, inputTokens: 10, outputTokens: 5 })
      expect(result.usage?.perLocale.fr).toMatchObject({ requests: 1, inputTokens: null, outputTokens: null })
      expect(result.usage?.total).toMatchObject({ requests: 2, inputTokens: null, outputTokens: null })
      expect(JSON.parse(await readFile(join(cwd, 'out/de.json'), 'utf8'))).toEqual({ hello: 'Hallo' })
      expect(calls).toBe(2)
    } finally { await rm(cwd, { recursive: true, force: true }) }
  })

  it('counts failed-then-success retries once each with unknown failure measurements', async () => {
    const model = scriptedModel([Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), { json: { items: [{ id: '1', text: 'Hallo' }] } }])
    const adapter = new AiAdapter(AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'fixture', review: false }),
      translationConfig({ concurrency: 1, retries: 1, failureMode: 'continue' }), { model })
    const result = await adapter.translateBatch({ texts: [{ id: '1', key: 'hello', value: 'Hello' }], sourceLocale: 'en', targetLocale: 'de' })
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(result.usage).toMatchObject({ requests: 2, inputTokens: null, outputTokens: null, costUsd: null })
    expect(result.usage?.attempts?.[1]?.observations[0]).toMatchObject({ inputTokens: 10, outputTokens: 5 })
  })

  it('counts normally returned truncation once and retains measured tokens', async () => {
    const model = scriptedModel([{ json: { items: [] }, finishReason: 'length' }])
    const adapter = new AiAdapter(AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'fixture', review: false }),
      translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model })
    const result = await adapter.translateBatch({ texts: [{ id: '1', key: 'hello', value: 'Hello' }], sourceLocale: 'en', targetLocale: 'de' })
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(result.usage).toMatchObject({ requests: 1, inputTokens: 10, outputTokens: 5 })
    expect(result.usage?.attempts).toHaveLength(1)
  })

  it('isolates cancellation snapshots for callers sharing the same stop reason', async () => {
    const firstEntered = deferred<void>()
    const secondEntered = deferred<void>()
    let calls = 0
    const model = new MockLanguageModelV4({ doGenerate: async () => {
      if (++calls === 1) firstEntered.resolve()
      else secondEntered.resolve()
      return new Promise<never>(() => {})
    } })
    const adapter = new AiAdapter(AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'fixture', review: false }),
      translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model })
    const controller = new AbortController()
    const request = { texts: [{ id: '1', key: 'hello', value: 'Hello' }], sourceLocale: 'en', targetLocale: 'de', signal: controller.signal }
    const first = adapter.translateBatch(request).catch((error: unknown) => error)
    await firstEntered.promise
    const second = adapter.translateBatch(request).catch((error: unknown) => error)
    await secondEntered.promise
    const reason = new ExecutionStoppedError('CANCELLED')
    controller.abort(reason)
    const errors = await Promise.all([first, second])
    for (const error of errors) {
      expect(error).toBeInstanceOf(ExecutionStoppedError)
      expect(getErrorUsage(error)).toMatchObject({ requests: 1, inputTokens: null })
      expect(error).not.toBe(reason)
    }
    expect(errors[0]).not.toBe(errors[1])
    expect(getErrorUsage(reason)).toBeUndefined()
    expect(calls).toBe(2)
  })

  it('isolates two overlapping calls on the same adapter', async () => {
    const entered = deferred<void>()
    const release = deferred<void>()
    let calls = 0
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        if (++calls === 1) { entered.resolve(); await release.promise }
        return {
          content: [{ type: 'text', text: JSON.stringify({ items: [{ id: '1', text: 'Hallo' }] }) }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }, warnings: [],
        }
      },
    })
    const adapter = new AiAdapter(AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'fixture', review: false }),
      translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model })
    const request = { texts: [{ id: '1', key: 'hello', value: 'Hello' }], sourceLocale: 'en', targetLocale: 'de' }
    const controller = new AbortController()
    const first = adapter.translateBatch({ ...request, signal: controller.signal })
    await entered.promise
    const second = await adapter.translateBatch({ ...request, signal: controller.signal })
    release.resolve()
    expect(second.usage).toMatchObject({ requests: 1, inputTokens: 10 })
    expect((await first).usage).toMatchObject({ requests: 1, inputTokens: 10 })
    expect(calls).toBe(2)
  })
})
