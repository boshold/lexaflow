import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createEngine, ExecutionStoppedError, LexaflowConfigSchema, parseLock, type TranslateResult, type TranslationAdapter, type WatchSession } from '../../src/index.js'
import { createWatcher } from '../../src/watch/watcher.js'

const directories: string[] = []
const sessions: WatchSession[] = []
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.stop().catch(() => {})
  for (const cwd of directories.splice(0)) await rm(cwd, { recursive: true, force: true })
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}
async function fixture(targetLocales = ['de']) {
  const cwd = await mkdtemp(resolve('.watch-session-'))
  directories.push(cwd)
  await mkdir(join(cwd, 'sources'))
  await writeFile(join(cwd, 'sources/main.json'), '{"hello":"Hello"}')
  const adapter: TranslationAdapter = {
    name: 'watch-fixture', validateConfig() {}, checkStatus: vi.fn(async () => ({ available: true })),
    translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale} ${text.value}` })) })),
  }
  const config = LexaflowConfigSchema.parse({ sourceLocale: 'en', targetLocales, sourceFiles: ['sources/*.json'], outputDir: 'out', outputFormat: 'vue-i18n', lockFile: 'state.lock', adapter, watch: { debounce: 100 }, translation: { batchSize: 1 } })
  const engine = createEngine(config, { cwd })
  return { cwd, config, engine, adapter }
}
const read = async (file: string) => z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(file, 'utf8')))

describe('watch sessions with real filesystem events', () => {
  it('starts provider-free, co-owns repeated public watches and permits restart after stop', async () => {
    const f = await fixture()
    const before = process.listenerCount('SIGINT')
    const first = f.engine.watch({ mode: 'missing' })
    const second = f.engine.watch({ mode: 'incremental' })
    const session = await first
    sessions.push(session)
    expect(await second).toBe(session)
    expect(f.adapter.checkStatus).not.toHaveBeenCalled()
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    await Promise.all([f.engine.stopWatch(), session.stop(), f.engine.stopWatch()])
    await session.closed
    expect(process.listenerCount('SIGINT')).toBe(before)
    await f.engine.stopWatch()
    const restarted = await f.engine.watch()
    sessions.push(restarted)
    expect(restarted).not.toBe(session)
    await restarted.stop()
  })

  it('runs real add/change/unlink cycles with committed outputs and no startup translation', async () => {
    const f = await fixture()
    let completed = deferred<TranslateResult>()
    const watcher = createWatcher({ config: f.config, cwd: f.cwd, translate: async options => {
      const result = await f.engine.translate(options)
      completed.resolve(result)
      return result
    }, translateOptions: { prune: true } })
    const session = await watcher.start()
    sessions.push(session)
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    await writeFile(join(f.cwd, 'sources/extra.json'), '{"extra":"Extra"}')
    expect(await completed.promise).toMatchObject({ translated: 2, failed: 0 })
    expect(await read(join(f.cwd, 'out/de.json'))).toEqual({ hello: 'de Hello', extra: 'de Extra' })
    completed = deferred<TranslateResult>()
    await writeFile(join(f.cwd, 'sources/main.json'), '{"hello":"Changed"}')
    expect(await completed.promise).toMatchObject({ translated: 1, failed: 0 })
    expect(await read(join(f.cwd, 'out/de.json'))).toEqual({ hello: 'de Changed', extra: 'de Extra' })
    completed = deferred<TranslateResult>()
    await unlink(join(f.cwd, 'sources/extra.json'))
    expect(await completed.promise).toMatchObject({ translated: 0, failed: 0 })
    expect(await read(join(f.cwd, 'out/de.json'))).toEqual({ hello: 'de Changed' })
    await session.stop()
    await session.closed
  })

  it('survives malformed source edits and translates after the source is repaired', async () => {
    const f = await fixture()
    const malformed = deferred<void>()
    const completed = deferred<TranslateResult>()
    const watcher = createWatcher({ config: f.config, cwd: f.cwd, translate: async options => {
      try { const result = await f.engine.translate(options); completed.resolve(result); return result }
      catch (error) { malformed.resolve(); throw error }
    } })
    const session = await watcher.start()
    sessions.push(session)
    await writeFile(join(f.cwd, 'sources/main.json'), '{broken')
    await malformed.promise
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    await writeFile(join(f.cwd, 'sources/main.json'), '{"hello":"Repaired"}')
    expect(await completed.promise).toMatchObject({ translated: 1, failed: 0 })
    expect(await read(join(f.cwd, 'out/de.json'))).toEqual({ hello: 'de Repaired' })
    await session.stop()
  })

  it('drains an interrupted held request and retains completed locale writes and usage', async () => {
    const f = await fixture(['de', 'fr'])
    const held = deferred<void>()
    const released = deferred<void>()
    const completed = deferred<TranslateResult>()
    vi.mocked(f.adapter.translateBatch).mockImplementation(async request => {
      if (request.targetLocale === 'fr') {
        held.resolve()
        await new Promise<never>((_, reject) => {
          request.signal?.addEventListener('abort', () => {
            released.resolve()
            reject(new ExecutionStoppedError('CANCELLED'))
          }, { once: true })
        })
      }
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `de ${text.value}` })), usage: { requests: 1, inputTokens: 5, outputTokens: 2, costUsd: 0, paidEquivalentUsd: 0, model: 'fixture' } }
    })
    const watcher = createWatcher({ config: f.config, cwd: f.cwd, translate: async options => {
      const result = await f.engine.translate(options)
      completed.resolve(result)
      return result
    } })
    const session = await watcher.start()
    sessions.push(session)
    await writeFile(join(f.cwd, 'sources/main.json'), '{"hello":"Changed"}')
    await held.promise
    await writeFile(join(f.cwd, 'sources/main.json'), '{"hello":"Changed"}')
    await session.stop()
    await released.promise
    expect(await completed.promise).toMatchObject({ translated: 1, pending: 1, failed: 0, cancelled: true, usage: { total: { requests: 1, inputTokens: 5, outputTokens: 2 } } })
    expect(await read(join(f.cwd, 'out/de.json'))).toEqual({ hello: 'de Changed' })
    const lock = parseLock(await readFile(join(f.cwd, 'state.lock'), 'utf8'), 'state.lock')
    expect(Object.values(lock.groups)[0]?.targets.de).toBeDefined()
    expect(Object.values(lock.groups)[0]?.targets.fr).toBeUndefined()
    expect(f.adapter.translateBatch).toHaveBeenCalledTimes(2)
    await session.closed
  })
})
