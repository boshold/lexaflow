import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createEngine, LexaflowConfigSchema, parseLock, type TranslateResult, type WatchSession } from '../../src/index.js'
import { createWatcher } from '../../src/watch/watcher.js'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { countTokens } from '../../src/adapters/ai/tokens.js'
import { createCodexRunner } from '../../src/adapters/ai/agent/codex.js'
import { createAgentLanguageModel, type AgentRunRequest, type AgentRunner } from '../../src/adapters/ai/agent/language-model.js'
import { createSubscriptionDefinition } from '../../src/adapters/ai/providers/subscription.js'
import { translationConfig } from '../support/config.js'

// Tokenizer startup precedes the cancellation and cleanup clocks.
beforeAll(async () => { await countTokens('Hello') }, 30_000)

const fixtureParent = fileURLToPath(new URL('../.tmp/subscription-watch/', import.meta.url))
const posix = process.platform === 'linux' || process.platform === 'darwin'
const pidRecord = z.object({ pid: z.number().int().positive() })
const outputRecord = z.record(z.string(), z.unknown())

interface OwnedPid { pid: number; kind: 'native' | 'bridge' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

function pidExists(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    throw error
  }
}

async function readReadyPid(root: string): Promise<number> {
  try { return pidRecord.parse(JSON.parse(await readFile(join(root, 'ready.json'), 'utf8'))).pid }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 0
    throw error
  }
}

describe.skipIf(!posix)('subscription cleanup through repeated watch cycles', () => {
  it.each(['stop', 'deadline'] as const)('awaits actual SDK native exit before %s settles', async mode => {
    await mkdir(fixtureParent, { recursive: true })
    const cwd = await mkdtemp(join(fixtureParent, 'case-'))
    const owned: OwnedPid[] = []
    const requests: AgentRunRequest[] = []
    const results: TranslateResult[] = []
    let completed = deferred<TranslateResult>()
    const held = deferred<void>()
    let session: WatchSession | undefined
    let activeTranslation: Promise<TranslateResult> | undefined
    let calls = 0
    try {
      const home = join(cwd, 'home')
      await mkdir(join(home, '.codex'), { recursive: true })
      await mkdir(join(cwd, 'sources'))
      const source = join(cwd, 'sources/main.json')
      await writeFile(source, '{"hello":"Initial"}')
      const executable = join(cwd, 'native.mjs')
      await writeFile(executable, `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const config = JSON.parse(readFileSync(import.meta.filename + '.json', 'utf8'))
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n')
process.stdin.resume()
process.on('SIGTERM', () => writeFileSync(join(config.root, 'term.json'), 'received'))
emit({ type: 'thread.started', thread_id: 'watch-fixture' })
emit({ type: 'turn.started' })
if (config.hold) {
  writeFileSync(join(config.root, 'ready.json'), JSON.stringify({ pid: process.pid }))
  setInterval(() => {}, 1000)
} else {
  emit({ type: 'item.completed', item: { id: 'watch-message', type: 'agent_message', text: JSON.stringify({ items: [{ id: '1', text: 'Hallo' }] }) } })
  emit({ type: 'turn.completed', usage: { input_tokens: 7, cached_input_tokens: 2, output_tokens: 3 } })
  process.exit(0)
}
`)
      await chmod(executable, 0o700)
      const native = createCodexRunner({
        executable,
        env: { HOME: home, CODEX_HOME: join(home, '.codex'), PATH: dirname(process.execPath) },
        onProcess: (pid, kind) => owned.push({ pid, kind }),
      })
      const runner: AgentRunner = {
        preflight: async () => {},
        async run(request) {
          requests.push(request)
          const call = ++calls
          await writeFile(`${executable}.json`, JSON.stringify({ root: cwd, hold: call === 6 }))
          const pending = native.run(request)
          void pending.catch(() => {})
          if (call === 6) {
            await expect.poll(() => readReadyPid(cwd), { timeout: 5000 }).toBeGreaterThan(0)
            held.resolve()
          }
          return pending
        },
      }
      const ai = AiConfigSchema.parse({ provider: 'codex', review: false })
      const { meta } = createSubscriptionDefinition('codex', runner, 'none')
      const adapter = new AiAdapter(ai, translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model: createAgentLanguageModel('codex', undefined, runner), meta })
      adapter.checkStatus = async () => ({ available: true })
      const config = LexaflowConfigSchema.parse({
        sourceLocale: 'en', targetLocales: ['de', 'fr'], sourceFiles: ['sources/*.json'],
        outputDir: 'out', outputFormat: 'vue-i18n', lockFile: 'state.lock', adapter,
        watch: { debounce: 100 }, translation: { batchSize: 1 },
      })
      const engine = createEngine(config, { cwd })
      const deadlineAt = mode === 'deadline' ? Date.now() + 12_000 : undefined
      const watcher = createWatcher({
        config, cwd, translateOptions: { deadlineAt, shutdownTimeoutMs: 600 },
        translate: async options => {
          activeTranslation = engine.translate(options)
          const result = await activeTranslation
          results.push(result)
          completed.resolve(result)
          return result
        },
      })
      session = await watcher.start()
      const closure = session.closed.then(
        () => ({ error: undefined, survivors: owned.filter(child => pidExists(child.pid)) }),
        (error: unknown) => ({ error, survivors: owned.filter(child => pidExists(child.pid)) }),
      )
      function whileOpen<T>(ready: Promise<T>): Promise<T> {
        return Promise.race([ready, closure.then(({ error }) => { throw error ?? new Error('Watcher closed before the native fixture was ready') })])
      }
      expect(calls).toBe(0)
      for (const value of ['First', 'Second']) {
        await writeFile(source, JSON.stringify({ hello: value }))
        expect(await whileOpen(completed.promise)).toMatchObject({
          translated: 2, failed: 0,
          usage: { total: { requests: 2, inputTokens: 14, outputTokens: 6, costUsd: 0 } },
        })
        expect(owned).toHaveLength(calls * 2)
        for (const child of owned) expect(pidExists(child.pid)).toBe(false)
        completed = deferred<TranslateResult>()
      }
      await writeFile(source, '{"hello":"Third"}')
      await whileOpen(held.promise)
      expect(calls).toBe(6)
      expect(owned.filter(child => pidExists(child.pid)).map(child => child.kind).sort()).toEqual(['bridge', 'native'])
      const outputBefore = await readFile(join(cwd, 'out/de.json'), 'utf8')
      expect(outputRecord.parse(JSON.parse(outputBefore))).toEqual({ hello: 'Hallo' })
      // Queue a cycle without changing the active transaction's source snapshot.
      await writeFile(source, '{"hello":"Third"}')
      if (mode === 'stop') {
        const stoppedAt = Date.now()
        await session.stop()
        expect(Date.now() - stoppedAt).toBeLessThan(1500)
        for (const child of owned) expect(pidExists(child.pid), `${child.kind} PID ${child.pid} must exit before stop settles`).toBe(false)
      }
      const closed = await closure
      expect(closed.error).toEqual(mode === 'stop' ? undefined : expect.objectContaining({ code: 'DEADLINE_EXCEEDED' }))
      expect(closed.survivors, 'owned PIDs must exit before closed settles, without emergency cleanup').toEqual([])
      if (deadlineAt !== undefined) expect(Date.now()).toBeLessThan(deadlineAt + 1500)
      expect(await completed.promise).toMatchObject({
        translated: 1, pending: 1, failed: 0,
        usage: {
          total: { requests: 2, inputTokens: null, outputTokens: null, costUsd: 0, paidEquivalentUsd: null },
          perLocale: { de: { requests: 1, inputTokens: 7 }, fr: { requests: 1, inputTokens: null } },
        },
      })
      expect(requests.map(request => request.deadlineAt)).toEqual(Array(6).fill(deadlineAt))
      expect(requests.map(request => request.shutdownTimeoutMs)).toEqual(Array(6).fill(600))
      expect(owned.filter(child => child.kind === 'native')).toHaveLength(6)
      expect(owned.filter(child => child.kind === 'bridge')).toHaveLength(6)
      expect(await readFile(join(cwd, 'term.json'), 'utf8')).toBe('received')
      expect(await readFile(join(cwd, 'out/de.json'), 'utf8')).toBe(outputBefore)
      const lock = parseLock(await readFile(join(cwd, 'state.lock'), 'utf8'), 'state.lock')
      expect(lock.version).toBe(8)
      const group = Object.values(lock.groups)[0]
      expect(group?.targets.de).toBeDefined()
      expect(group?.targets.fr).toBeDefined()
      expect(group?.targets.de?.inputHash).not.toBe(group?.targets.fr?.inputHash)
      expect(results).toHaveLength(3)
      await writeFile(source, '{"hello":"After stop"}')
      if (mode === 'stop') await expect(session.stop()).resolves.toBeUndefined()
      else await expect(session.stop()).rejects.toBe(closed.error)
      expect(calls).toBe(6)
      for (const child of owned) expect(pidExists(child.pid)).toBe(false)
    } finally {
      await session?.stop().catch(() => {})
      for (const child of owned) if (pidExists(child.pid)) process.kill(child.pid, 'SIGKILL')
      for (const child of owned) await expect.poll(() => pidExists(child.pid), { timeout: 5000 }).toBe(false)
      await activeTranslation?.catch(() => {})
      await rm(cwd, { recursive: true, force: true })
    }
  }, 25_000)
})
