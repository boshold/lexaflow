import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEngine, type LexaflowConfig, type TranslationAdapter } from '../../src/index.js'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AgentError } from '../../src/adapters/ai/agent/errors.js'
import { createAgentLanguageModel, type AgentRunner } from '../../src/adapters/ai/agent/language-model.js'
import { createSubscriptionDefinition } from '../../src/adapters/ai/providers/subscription.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { ConfigError } from '../../src/core/errors.js'
import { translationConfig } from '../support/config.js'

const directories: string[] = []
const secret = 'untrusted-provider-secret'
afterEach(async () => { for (const cwd of directories.splice(0)) await rm(cwd, { recursive: true, force: true }) })

function adapterFor(error: unknown) {
  const runner: AgentRunner = {
    preflight: vi.fn(async () => { throw error }),
    run: vi.fn(async () => { throw new Error('Provider generation must not run') }),
  }
  const model = createAgentLanguageModel('codex', undefined, runner)
  const { meta } = createSubscriptionDefinition('codex', runner, 'none')
  return {
    runner,
    adapter: new AiAdapter(AiConfigSchema.parse({ provider: 'codex', review: false }),
      translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model, reviewModel: model, meta }),
  }
}

async function fixture(error: unknown) {
  const cwd = await mkdtemp(resolve('.grouped-provider-setup-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), '{"hello":"Open settings"}')
  const config: Partial<LexaflowConfig> = {
    sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n',
  }
  const bootstrap: TranslationAdapter = {
    name: 'fixture', validateConfig() {}, checkStatus: async () => ({ available: true }),
    translateBatch: async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }),
  }
  const { adapter, runner } = adapterFor(error)
  return { cwd, runner, engine: createEngine({ ...config, adapter }, { cwd }),
    bootstrap: () => createEngine({ ...config, adapter: bootstrap }, { cwd }).translate(),
    lock: () => readFile(join(cwd, '.lexaflow-lock.json'), 'utf8'),
    output: () => readFile(join(cwd, 'out/de.json'), 'utf8'),
  }
}

describe('grouped subscription setup diagnostics', () => {
  it.each([
    ['sdk-missing', 'AI_SDK_MISSING'], ['cli-missing', 'AI_CLI_MISSING'], ['auth', 'AI_NOT_LOGGED_IN'],
  ] as const)('retains safe %s diagnostics through public translation and review', async (kind, code) => {
    for (const operation of ['translate', 'review'] as const) {
      const f = await fixture(new AgentError(kind, secret))
      if (operation === 'review') await f.bootstrap()
      const before = operation === 'review' ? [await f.lock(), await f.output()] : undefined
      const result = operation === 'translate' ? await f.engine.translate({ mode: 'missing' })
        : await f.engine.review({ checks: ['unchanged'] })
      expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code, locale: 'de', severity: 'error' })]))
      expect(JSON.stringify(result)).not.toContain(secret)
      expect(result.usage?.total.requests).toBe(0)
      expect(f.runner.preflight).toHaveBeenCalledOnce()
      expect(f.runner.run).not.toHaveBeenCalled()
      if (operation === 'translate') {
        expect(result).toMatchObject({ translated: 0, pending: 1, failed: 1 })
        await expect(f.output()).rejects.toMatchObject({ code: 'ENOENT' })
      } else {
        expect(result).toMatchObject({ locales: [{ reviewed: 1, corrected: 0, failed: 1 }] })
        expect([await f.lock(), await f.output()]).toEqual(before)
      }
    }
  })

  it.each([
    new Error(`AI_SDK_MISSING: ${secret}`),
    new ConfigError(`AI_SDK_MISSING: ${secret}`),
    new ConfigError(`AI_UNKNOWN: ${secret}`),
  ])('does not trust setup-like messages from arbitrary errors: %s', async error => {
    for (const operation of ['translate', 'review'] as const) {
      const f = await fixture(error)
      if (operation === 'review') await f.bootstrap()
      const result = operation === 'translate' ? await f.engine.translate()
        : await f.engine.review({ checks: ['unchanged'] })
      expect(result.diagnostics?.some(diagnostic => diagnostic.code === 'AI_SDK_MISSING')).toBe(false)
      expect(JSON.stringify(result)).not.toContain(secret)
      expect(f.runner.run).not.toHaveBeenCalled()
    }
  })

  it('does not probe subscription setup for offline or no-work operations', async () => {
    const f = await fixture(new AgentError('sdk-missing', secret))
    expect((await f.engine.validate()).isValid).toBe(true)
    await f.engine.status()
    await f.engine.qa()
    await f.engine.translate({ check: true })
    await f.engine.translate({ dry: true })
    await f.engine.review()
    await f.bootstrap()
    expect(await f.engine.translate({ mode: 'missing' })).toMatchObject({ translated: 0, pending: 0 })
    expect(f.runner.preflight).not.toHaveBeenCalled()
    expect(f.runner.run).not.toHaveBeenCalled()
  })
})
