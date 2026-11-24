import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { promises as fs } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEngine, ExecutionStoppedError } from '../../src/index.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { runReview } from '../../src/core/review.js'
import { UsageError } from '../../src/core/errors.js'
import { trackExecutionCleanup } from '../../src/core/execution-control.js'
import { parseGroupLock } from '../../src/lock/v8-codec.js'
import * as coordinator from '../../src/lock/coordinator.js'
import type { WriteControl, WriteLease } from '../../src/lock/coordinator.js'
import type { TranslateBatchRequest, TranslateBatchResult, TranslationAdapter, ReviewRequest, ReviewResult } from '../../src/types/adapter.js'

const directories: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const cwd of directories.splice(0)) await rm(cwd, { recursive: true, force: true })
})

function deferred<T>() {
  let resolveValue!: (value: T) => void
  const promise = new Promise<T>(resolve => { resolveValue = resolve })
  return { promise, resolve: resolveValue }
}

async function fixture(locales = ['de', 'fr', 'es']) {
  const cwd = await mkdtemp(resolve('.execution-control-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify({ hello: 'Open settings' }))
  const calls: TranslateBatchRequest[] = []
  const adapter: TranslationAdapter = {
    name: 'fake', validateConfig() {}, checkStatus: vi.fn(async () => ({ available: true })),
    translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async request => {
      calls.push(request)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `Translated ${text.value}` })) }
    }),
  }
  const config = { sourceLocale: 'en', targetLocales: locales, sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n' as const, adapter }
  const engine = createEngine(config, { cwd })
  const context = { cwd, config, sources: [{ file: 'source.json', namespace: 'source' }], adapter }
  const lock = async () => parseGroupLock(await readFile(join(cwd, '.lexaflow-lock.json'), 'utf8'), join(cwd, '.lexaflow-lock.json'))
  const assertClean = async () => {
    const files = await readdir(cwd)
    expect(files.some(file => file.includes('.lexaflow-write') || file.includes('transaction.json'))).toBe(false)
  }
  return { cwd, calls, adapter, config, context, engine, lock, assertClean }
}

describe('public execution control', () => {
  it('preserves an unexpected factory failure when its owned cleanup also times out', async () => {
    const f = await fixture(['de'])
    const held = deferred<void>()
    const failure = new Error('Unexpected factory failure')
    try {
      await expect(runGroupedPipeline({ ...f.context, adapter: undefined, createAdapter: (_config, control) => {
        trackExecutionCleanup(held.promise, control ?? {})
        throw failure
      } }, { shutdownTimeoutMs: 20 })).rejects.toBe(failure)
      expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    } finally { held.resolve() }
  })

  it('rejects a pre-cancelled run before provider construction or writes', async () => {
    const f = await fixture()
    const controller = new AbortController()
    controller.abort(new Error('private reason'))
    await expect(f.engine.translate({ signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED', message: 'Execution cancelled' })
    expect(f.adapter.checkStatus).not.toHaveBeenCalled()
    expect(await readdir(f.cwd)).toEqual(['source.json'])
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid deadline %s before work', async deadlineAt => {
    const f = await fixture()
    await expect(f.engine.translate({ deadlineAt })).rejects.toBeInstanceOf(UsageError)
    expect(f.adapter.checkStatus).not.toHaveBeenCalled()
    expect(await readdir(f.cwd)).toEqual(['source.json'])
  })

  it('interrupts held readiness without dispatching or writing source artifacts', async () => {
    const f = await fixture()
    const entered = deferred<void>()
    const held = deferred<{ available: boolean }>()
    const controller = new AbortController()
    f.adapter.checkStatus = vi.fn(async control => {
      expect(control?.signal).toBeInstanceOf(AbortSignal)
      entered.resolve()
      return held.promise
    })
    const result = f.engine.translate({ signal: controller.signal })
    await entered.promise
    controller.abort()
    await expect(result).resolves.toMatchObject({ cancelled: true, translated: 0, pending: 3, failed: 0, sourceFilesWritten: 0 })
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    held.resolve({ available: true })
    await f.assertClean()
    expect(await readdir(f.cwd)).not.toContain('.lexaflow-lock.json')
  })

  it('interrupts a direct public pipeline factory with control passed to it', async () => {
    const f = await fixture(['de'])
    const entered = deferred<void>()
    const held = deferred<TranslationAdapter>()
    const controller = new AbortController()
    const result = runGroupedPipeline({ ...f.context, adapter: undefined, createAdapter: (_config, control) => {
      expect(control?.signal).toBeInstanceOf(AbortSignal)
      entered.resolve()
      return held.promise
    } }, { signal: controller.signal })
    await entered.promise
    controller.abort()
    await expect(result).resolves.toMatchObject({ cancelled: true, translated: 0, pending: 1, failed: 0 })
    held.resolve(f.adapter)
    expect(f.adapter.checkStatus).not.toHaveBeenCalled()
    await f.assertClean()
  })

  it('commits a completed locale, keeps cancelled work pending and ignores a late response', async () => {
    const f = await fixture()
    const entered = deferred<void>()
    const held = deferred<TranslateBatchResult>()
    const controller = new AbortController()
    let lateRequest: TranslateBatchRequest | undefined
    f.adapter.translateBatch = vi.fn<TranslationAdapter['translateBatch']>(async request => {
      f.calls.push(request)
      if (request.targetLocale === 'fr') { lateRequest = request; entered.resolve(); return held.promise }
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `Translated ${text.value}` })),
        usage: { requests: 1, inputTokens: 9, outputTokens: 4, costUsd: 0.02, paidEquivalentUsd: 0.02, model: 'fake' } }
    })
    const result = f.engine.translate({ signal: controller.signal })
    await entered.promise
    controller.abort()
    const completed = await result
    expect(completed).toMatchObject({ cancelled: true, translated: 1, pending: 2, failed: 0, sourceFilesWritten: 0,
      usage: { total: { requests: 1, inputTokens: 9, outputTokens: 4, costUsd: 0.02 } } })
    expect(f.calls.map(request => request.targetLocale)).toEqual(['de', 'fr'])
    expect(f.calls.every(request => request.signal?.aborted)).toBe(true)
    expect(await readFile(join(f.cwd, 'out/de.json'), 'utf8')).toContain('Translated Open settings')
    expect(await readdir(join(f.cwd, 'out'))).toEqual(['de.json'])
    expect(Object.keys((await f.lock()).groups['["source",["hello"]]']?.targets ?? {})).toEqual(['de'])
    held.resolve({ translations: lateRequest?.texts.map(text => ({ id: text.id, translatedValue: 'Late correction' })) ?? [] })
    await held.promise
    expect(await readdir(join(f.cwd, 'out'))).toEqual(['de.json'])
    await f.assertClean()
  })

  it('retains the original absolute deadline and stops a non-cooperative active request', async () => {
    const f = await fixture()
    vi.useFakeTimers()
    const deadlineAt = Date.now() + 5000
    const entered = deferred<void>()
    const held = deferred<TranslateBatchResult>()
    let request: TranslateBatchRequest | undefined
    f.adapter.translateBatch = vi.fn(async value => { request = value; entered.resolve(); return held.promise })
    const result = f.engine.translate({ deadlineAt })
    await entered.promise
    expect(request?.deadlineAt).toBe(deadlineAt)
    await vi.advanceTimersByTimeAsync(5000)
    await expect(result).resolves.toMatchObject({ deadlineExceeded: true, translated: 0, pending: 3, failed: 0, sourceFilesWritten: 0 })
    expect(request?.signal?.reason).toBeInstanceOf(ExecutionStoppedError)
    expect(request?.signal?.reason.code).toBe('DEADLINE_EXCEEDED')
    expect(f.adapter.translateBatch).toHaveBeenCalledOnce()
    held.resolve({ translations: [] })
    await f.assertClean()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('observes an elapsed deadline after synchronous offline estimation without waiting for the timer turn', async () => {
    const f = await fixture(['de'])
    const deadlineAt = Date.now() + 5000
    const result = await runGroupedPipeline({ ...f.context, estimateOffline: async () => {
      vi.spyOn(Date, 'now').mockReturnValue(deadlineAt + 1)
      return { requests: 1, inputTokens: 1, outputTokens: 1, costUsd: 0, paidEquivalentUsd: 0, model: 'fake' }
    } }, { dry: true, deadlineAt })
    expect(result).toMatchObject({ deadlineExceeded: true, translated: 0, pending: 1, failed: 0 })
    expect(f.adapter.checkStatus).not.toHaveBeenCalled()
    expect(await readdir(f.cwd)).toEqual(['source.json'])
  })

  it('classifies cancellation while acquiring an occupied writer as cancellation, not contention', async () => {
    const f = await fixture(['de'])
    const entered = deferred<void>()
    const acquire = coordinator.withWriteResources
    function observedAcquire<T>(resources: readonly string[], operation: (lease: WriteLease) => Promise<T>, control: WriteControl = {}): Promise<T> {
      return acquire(resources, operation, { ...control, onWait: () => entered.resolve() })
    }
    vi.spyOn(coordinator, 'withWriteResources').mockImplementation(observedAcquire)
    await acquire([join(f.cwd, '.lexaflow-lock.json')], async () => {
      const controller = new AbortController()
      const run = f.engine.translate({ signal: controller.signal })
      const rejected = expect(run).rejects.toMatchObject({ code: 'CANCELLED' })
      await entered.promise
      controller.abort()
      await rejected
    })
    expect(f.adapter.checkStatus).not.toHaveBeenCalled()
    await f.assertClean()
  })

  it('retains a durable transaction when cancellation arrives at the commit receipt', async () => {
    const f = await fixture(['de'])
    const controller = new AbortController()
    const result = await runGroupedPipeline({ ...f.context, transactionBarrier: async point => {
      if (point === 'committed') controller.abort()
    } }, { signal: controller.signal })
    expect(result).toMatchObject({ cancelled: true, translated: 1, pending: 0, failed: 0, sourceFilesWritten: 0 })
    expect((await f.lock()).revision).toBe(1)
    expect(await readFile(join(f.cwd, 'out/de.json'), 'utf8')).toContain('Translated Open settings')
    await f.assertClean()
  })

  it('reports cancellation at the final durable commit even when source artifacts are already current', async () => {
    const f = await fixture(['de'])
    await f.engine.translate()
    const before = await f.lock()
    f.adapter.translateBatch = async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: `Changed ${text.value}` })) })
    const controller = new AbortController()
    const result = await runGroupedPipeline({ ...f.context, transactionBarrier: async point => {
      if (point === 'committed') controller.abort()
    } }, { signal: controller.signal, force: true })
    expect(result).toMatchObject({ cancelled: true, translated: 1, pending: 0, failed: 0, sourceFilesWritten: 0 })
    expect((await f.lock()).revision).toBe(before.revision + 1)
    expect(await readFile(join(f.cwd, 'out/de.json'), 'utf8')).toContain('Changed Open settings')
    await f.assertClean()
  })

  it('reports cancellation after the final review receipt while retaining accepted memory', async () => {
    const f = await fixture(['de'])
    f.adapter.translateBatch = async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) })
    await f.engine.translate()
    f.adapter.review = async request => ({ corrections: [], confirmedIds: request.texts.map(text => text.id), failed: 0, dropped: 0, notSent: 0 })
    const controller = new AbortController()
    const result = await runReview({ ...f.context, transactionBarrier: async point => {
      if (point === 'committed') controller.abort()
    } }, { signal: controller.signal, checks: ['unchanged'] })
    expect(result.cancelled).toBe(true)
    expect(result.locales[0]).toMatchObject({ unchanged: 1, reviewed: 1, failed: 0 })
    expect((await f.lock()).groups['["source",["hello"]]']?.targets.de?.reviewed).toBeDefined()
    await f.assertClean()
  })

  it('reports cancellation during final writer guard cleanup without losing durable translation counts', async () => {
    const f = await fixture(['de'])
    const controller = new AbortController()
    const unlink = fs.unlink
    vi.spyOn(fs, 'unlink').mockImplementation(async path => {
      if (typeof path === 'string' && path.endsWith('.owner')) controller.abort()
      await unlink(path)
    })
    const result = await f.engine.translate({ signal: controller.signal })
    expect(controller.signal.aborted).toBe(true)
    expect(result).toMatchObject({ cancelled: true, translated: 1, pending: 0, failed: 0, sourceFilesWritten: 1 })
    expect((await f.lock()).groups['["source",["hello"]]']?.targets.de).toBeDefined()
    await f.assertClean()
  })

  it('reports cancellation during final writer guard cleanup without losing durable review acceptance', async () => {
    const f = await fixture(['de'])
    f.adapter.translateBatch = async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) })
    await f.engine.translate()
    f.adapter.review = async request => ({ corrections: [], confirmedIds: request.texts.map(text => text.id), failed: 0, dropped: 0, notSent: 0 })
    const controller = new AbortController()
    const unlink = fs.unlink
    vi.spyOn(fs, 'unlink').mockImplementation(async path => {
      if (typeof path === 'string' && path.endsWith('.owner')) controller.abort()
      await unlink(path)
    })
    const result = await f.engine.review({ signal: controller.signal, checks: ['unchanged'] })
    expect(controller.signal.aborted).toBe(true)
    expect(result.cancelled).toBe(true)
    expect(result.locales[0]).toMatchObject({ unchanged: 1, reviewed: 1, failed: 0 })
    expect((await f.lock()).groups['["source",["hello"]]']?.targets.de?.reviewed).toBeDefined()
    await f.assertClean()
  })

  it('preserves completed review acceptance and counts interrupted and unsent locales honestly', async () => {
    const f = await fixture()
    f.adapter.translateBatch = async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) })
    await f.engine.translate()
    const entered = deferred<void>()
    const held = deferred<ReviewResult>()
    const controller = new AbortController()
    const requests: ReviewRequest[] = []
    f.adapter.review = vi.fn<NonNullable<TranslationAdapter['review']>>(async request => {
      requests.push(request)
      if (request.targetLocale === 'fr') { entered.resolve(); return held.promise }
      return { corrections: [], confirmedIds: request.texts.map(text => text.id), failed: 0, dropped: 0, notSent: 0 }
    })
    const result = runReview(f.context, { checks: ['unchanged'], signal: controller.signal })
    await entered.promise
    controller.abort()
    const completed = await result
    expect(completed.cancelled).toBe(true)
    expect(completed.locales.map(locale => ({ locale: locale.locale, reviewed: locale.reviewed, unchanged: locale.unchanged, failed: locale.failed, notSent: locale.notSent })))
      .toEqual([{ locale: 'de', reviewed: 1, unchanged: 1, failed: 0, notSent: 0 },
        { locale: 'fr', reviewed: 1, unchanged: 0, failed: 0, notSent: 0 },
        { locale: 'es', reviewed: 0, unchanged: 0, failed: 0, notSent: 1 }])
    expect(requests.map(request => request.targetLocale)).toEqual(['de', 'fr'])
    const targets = (await f.lock()).groups['["source",["hello"]]']?.targets
    expect(targets?.de?.reviewed).toBeDefined()
    expect(targets?.fr?.reviewed).toBeUndefined()
    held.resolve({ corrections: [], confirmedIds: [], failed: 0, dropped: 0, notSent: 0 })
    await f.assertClean()
  })
})
