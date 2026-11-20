import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { createEngine, createGroupId, ExecutionCleanupError, getAdapterErrorUsage, parseLock, type LexaflowConfig, type TranslationAdapter } from '../../src/index.js'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { createAgentLanguageModel, type AgentRunRequest, type AgentRunner } from '../../src/adapters/ai/agent/language-model.js'
import { createSubscriptionDefinition } from '../../src/adapters/ai/providers/subscription.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { countTokens } from '../../src/adapters/ai/tokens.js'
import { translationConfig } from '../support/config.js'

// Tokenizer startup precedes the cancellation and cleanup clocks.
beforeAll(async () => { await countTokens('Hello') }, 30_000)

const fixtureParent = fileURLToPath(new URL('../.tmp/grouped-cleanup/', import.meta.url))
const shutdownTimeoutMs = 30

describe('grouped cleanup timeout results', () => {
  it.each(['translate', 'review'] as const)('retains %s receipts and aggregate attempted usage on cleanup failure', async operation => {
    await mkdir(fixtureParent, { recursive: true })
    const cwd = await mkdtemp(join(fixtureParent, 'case-'))
    const cleanup = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    const requests: AgentRunRequest[] = []
    let aborted = false
    try {
      await writeFile(join(cwd, 'source.json'), '{"hello":"Hello"}')
      const bootstrap: TranslationAdapter = {
        name: 'fixture', validateConfig() {}, checkStatus: async () => ({ available: true }),
        translateBatch: async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }),
      }
      const config: Partial<LexaflowConfig> = {
        sourceLocale: 'en', targetLocales: ['de', 'fr', 'es'], sourceFiles: ['source.json'],
        outputDir: 'out', outputFormat: 'vue-i18n', lockFile: 'state.lock',
      }
      await createEngine({ ...config, adapter: bootstrap }, { cwd }).translate()
      const before = parseLock(await readFile(join(cwd, 'state.lock'), 'utf8'), 'state.lock')
      const outputsBefore = new Map(await Promise.all(['en', 'de', 'fr', 'es'].map(async locale =>
        [locale, await readFile(join(cwd, `out/${locale}.json`), 'utf8')] as const)))
      if (operation === 'translate') await writeFile(join(cwd, 'source.json'), '{"hello":"Open settings"}')
      const runner: AgentRunner = {
        preflight: async () => {},
        async run(request) {
          requests.push(request)
          if (requests.length === 1) return {
            text: operation === 'translate' ? '{"items":[{"id":"1","text":"Hallo"}]}' : '{"corrections":[],"confirmedIds":["1"]}',
            finishReason: 'stop', usage: { inputTokens: 7, outputTokens: 3 },
          }
          try {
            await new Promise<void>(resolve => {
              const stop = () => { aborted = true; resolve() }
              if (request.abortSignal?.aborted) stop()
              else request.abortSignal?.addEventListener('abort', stop, { once: true })
            })
            await cleanup.promise
            return {
              text: operation === 'translate' ? '{"items":[{"id":"1","text":"Late"}]}' : '{"corrections":[],"confirmedIds":["1"]}',
              finishReason: 'stop', usage: { inputTokens: 7, outputTokens: 3 },
            }
          } finally { finished.resolve() }
        },
      }
      const model = createAgentLanguageModel('codex', undefined, runner)
      const { meta } = createSubscriptionDefinition('codex', runner, 'none')
      const adapter = new AiAdapter(AiConfigSchema.parse({ provider: 'codex', review: false }),
        translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model, reviewModel: model, meta })
      const engine = createEngine({ ...config, adapter }, { cwd })
      const caller = new AbortController()
      const deadlineAt = Date.now() + 30_000
      const options = { signal: caller.signal, deadlineAt, shutdownTimeoutMs }
      const pending = (operation === 'translate' ? engine.translate(options) : engine.review({ ...options, checks: ['unchanged'] }))
        .catch((error: unknown) => error)
      await expect.poll(() => requests.length, { timeout: 2000 }).toBe(2)
      const stoppedAt = Date.now()
      caller.abort()
      const outcome = await pending
      expect(outcome).toBeInstanceOf(ExecutionCleanupError)
      if (!(outcome instanceof ExecutionCleanupError)) throw new Error('Expected typed cleanup failure')
      expect(Date.now() - stoppedAt).toBeLessThan(1000)
      expect(aborted).toBe(true)
      expect(requests).toHaveLength(2)
      expect(requests.map(request => request.deadlineAt)).toEqual([deadlineAt, deadlineAt])
      expect(requests.map(request => request.shutdownTimeoutMs)).toEqual([shutdownTimeoutMs, shutdownTimeoutMs])
      const result = outcome.result
      expect(result).toBeDefined()
      if (result === undefined) throw new Error('Cleanup failure lost its partial result')
      expect(result).toMatchObject({ cancelled: true, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'CLEANUP_TIMEOUT', severity: 'error' })]) })
      expect(result.usage?.perLocale.de).toMatchObject({ requests: 1, inputTokens: 7, outputTokens: 3, costUsd: 0 })
      expect(result.usage?.perLocale.fr).toMatchObject({ requests: 1, inputTokens: null, outputTokens: null, costUsd: 0 })
      expect(result.usage?.perLocale.es).toBeUndefined()
      const usage = getAdapterErrorUsage(outcome)
      expect(usage).toEqual(result.usage?.total)
      expect(usage).toMatchObject({ requests: 2, inputTokens: null, outputTokens: null, costUsd: 0, paidEquivalentUsd: null })
      expect(usage?.attempts).toHaveLength(2)
      expect(usage?.attempts?.[0]?.observations[0]).toMatchObject({ inputTokens: 7, outputTokens: 3 })
      expect(usage?.attempts?.[1]?.observations[0]).toMatchObject({ inputTokens: null, outputTokens: null })
      const after = parseLock(await readFile(join(cwd, 'state.lock'), 'utf8'), 'state.lock')
      const groupId = createGroupId('source', ['hello'])
      expect(after.revision).toBe(before.revision + 1)
      expect(after.groups[groupId]?.targets.fr).toEqual(before.groups[groupId]?.targets.fr)
      expect(after.groups[groupId]?.targets.es).toEqual(before.groups[groupId]?.targets.es)
      for (const locale of ['en', 'fr', 'es']) expect(await readFile(join(cwd, `out/${locale}.json`), 'utf8')).toBe(outputsBefore.get(locale))
      if (operation === 'translate') {
        expect(result).toMatchObject({ translated: 1, pending: 2, failed: 0, sourceFilesWritten: 0 })
        expect(await readFile(join(cwd, 'out/de.json'), 'utf8')).toContain('Hallo')
        expect(after.groups[groupId]?.targets.de?.inputHash).not.toBe(before.groups[groupId]?.targets.de?.inputHash)
      } else {
        expect(result).toMatchObject({ locales: [
          { locale: 'de', reviewed: 1, unchanged: 1, corrected: 0, failed: 0, notSent: 0 },
          { locale: 'fr', reviewed: 1, unchanged: 0, corrected: 0, failed: 0, notSent: 0 },
          { locale: 'es', reviewed: 0, unchanged: 0, corrected: 0, failed: 0, notSent: 1 },
        ] })
        expect(await readFile(join(cwd, 'out/de.json'), 'utf8')).toBe(outputsBefore.get('de'))
        expect(after.groups[groupId]?.targets.de?.reviewed?.checks).toContain('unchanged')
      }
      expect((await readdir(cwd)).some(file => file.includes('transaction.json') || file.includes('.lexaflow-write'))).toBe(false)
      cleanup.resolve()
      await finished.promise
      expect(requests).toHaveLength(2)
      expect(getAdapterErrorUsage(outcome)).toEqual(usage)
      expect(parseLock(await readFile(join(cwd, 'state.lock'), 'utf8'), 'state.lock')).toEqual(after)
    } finally {
      cleanup.resolve()
      if (requests.length >= 2) await finished.promise
      await rm(cwd, { recursive: true, force: true })
    }
  }, 5000)
})
