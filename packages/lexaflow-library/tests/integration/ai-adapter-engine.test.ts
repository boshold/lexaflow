import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AgentError } from '../../src/adapters/ai/agent/errors.js'
import type { AgentRunRequest, AgentRunResult } from '../../src/adapters/ai/agent/language-model.js'
import { createSubscriptionDefinition } from '../../src/adapters/ai/providers/subscription.js'
import type { PriceLookup } from '../../src/adapters/ai/usage.js'
import type { AiConfig, TranslationConfig } from '../../src/types/config.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { runPipeline } from '../../src/core/engine.js'
import type { LexaflowConfig } from '../../src/types/config.js'
import { z } from 'zod'
import { scriptedModel, translatorModel } from '../unit/adapters/ai/mock-model.js'
import { parseGroupLock } from '../../src/lock/v8-codec.js'
import { createGroupId } from '../../src/utils/identity.js'
import { testConfig, translationConfig } from '../support/config.js'

const testDirs: string[] = []

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('AI adapter engine integration', () => {
  it.each(['duplicate', 'missing', 'corrupt', 'custom-duplicate'] as const)('withholds an entire pipe group after a %s member while committing a valid sibling', async kind => {
    const dir = mkdtempSync(resolve('.ai-response-groups-'))
    testDirs.push(dir)
    const source = (updated: boolean) => ({ amount: { $one: `{{count}} item${updated ? ' updated' : ''}`, $other: `{{count}} items${updated ? ' updated' : ''}` }, ready: `Ready${updated ? ' updated' : ''}` })
    writeFileSync(join(dir, 'source.json'), JSON.stringify(source(false)))
    let refuse = false
    const translate = (text: string) => text.replaceAll('items', 'Artikel').replaceAll('item', 'Artikel').replaceAll('Ready', 'Bereit').replaceAll('updated', 'aktualisiert')
    const model = translatorModel(items => {
      const rows = items.map(item => ({ id: item.id, text: translate(item.text) }))
      const member = items.find(item => item.text.includes(kind === 'corrupt' ? 'items' : 'item'))
      if (!refuse || !member) return rows
      if (kind === 'duplicate') return [...rows, { id: member.id, text: 'Mehrdeutig' }]
      if (kind === 'missing') return rows.filter(row => row.id !== member.id)
      return rows.map(row => row.id === member.id ? { ...row, text: 'Artikel ohne Platzhalter' } : row)
    })
    const ai = AiConfigSchema.parse({ provider: 'anthropic', apiKey: 'fixture', review: false })
    const adapter = new AiAdapter(ai, translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }), { model, pipePlurals: true, pipePluralCategories: true })
    adapter.checkStatus = async () => ({ available: true })
    const config = { sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n',
      adapter: 'ai', ai, output: { pipePlurals: 'cldr' }, translation: { concurrency: 1, retries: 0, failureMode: 'continue' } }
    const context = { cwd: dir, config, adapter, sources: [{ file: 'source.json', namespace: 'common' }] }
    expect((await runPipeline(context)).translated).toBe(2)
    const file = join(dir, 'out/de.json')
    const read = () => z.record(z.string(), z.string()).parse(JSON.parse(readFileSync(file, 'utf8')))
    const state = () => parseGroupLock(readFileSync(join(dir, '.lexaflow-lock.json'), 'utf8'), '.lexaflow-lock.json')
    const previous = read().amount
    const groupId = createGroupId('common', ['amount'])
    const previousTarget = state().groups[groupId]?.targets.de
    refuse = true
    if (kind === 'custom-duplicate') adapter.translateBatch = async request => {
      const rows = request.texts.map(item => ({ id: item.id, translatedValue: translate(item.value) }))
      const member = request.texts.find(item => item.value.includes('item'))
      return { translations: member ? [...rows, { id: member.id, translatedValue: 'Mehrdeutig' }] : rows }
    }
    writeFileSync(join(dir, 'source.json'), JSON.stringify(source(true)))
    expect(await runPipeline(context)).toMatchObject({ translated: 1, failed: 1, pending: 1 })
    expect(read()).toEqual({ amount: previous, ready: 'Bereit aktualisiert' })
    expect(state().groups[groupId]?.targets.de).toEqual(previousTarget)
  })

  it('writes plural, placeholder, note, and lock data through runPipeline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-ai-engine-'))
    testDirs.push(dir)
    writeFileSync(join(dir, 'common.json'), JSON.stringify({
      greeting: { $value: 'Hello {{name}}', $note: 'Friendly welcome' },
      items: { $one: 'One item', $other: '{{count}} items', $note: 'Shopping cart count' },
    }))
    const ai = AiConfigSchema.parse({
      provider: 'google',
      apiKey: 'not-a-real-key',
      review: false,
      batchSize: 10,
    })
    const translation = translationConfig({ concurrency: 1, retries: 2, failureMode: 'continue' })
    const model = scriptedModel([{
      json: {
        items: [
          { id: '1', text: 'Hallo <x id="1">name</x>' },
          { id: '2', text: 'Ein Artikel' },
          { id: '3', text: '<x id="1">count</x> Artikel' },
        ],
      },
    }])
    const adapter = new AiAdapter(ai, translation, {
      model,
      priceLookup: tokens => (tokens.inputTokens + tokens.outputTokens * 2) / 1_000_000,
    })
    adapter.checkStatus = async () => ({ available: true })
    const config = testConfig({
      sourceLocale: 'en',
      targetLocales: ['de'],
      sourceFiles: ['common.json'],
      outputFormat: 'i18next',
      outputDir: join(dir, 'output'),
      lockFile: join(dir, '.lexaflow-lock.json'),
      interpolation: { prefix: '{{', suffix: '}}' },
      contextSeparator: ' > ',
      output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false },
      watch: { debounce: 500 },
      translation,
      validation: {
        keyCollisions: true,
        crossFileCollisions: true,
        requiredSuffixes: [],
        orphanedKeys: 'ignore',
        dollarCheck: true,
        consistentInterpolation: true,
      },
      adapter: 'ai',
      ai,
    })

    const result = await runPipeline({
      config,
      adapter,
      sources: [{ file: 'common.json', namespace: 'common' }],
      cwd: dir,
    })

    expect(result).toMatchObject({
      translated: 3,
      failed: 0,
      usage: {
        perLocale: { de: { requests: 1, inputTokens: 10, outputTokens: 5, paidEquivalentUsd: 0.00002 } },
        total: { requests: 1, inputTokens: 10, outputTokens: 5, paidEquivalentUsd: 0.00002 },
      },
    })
    expect(JSON.parse(readFileSync(join(dir, 'output', 'de.json'), 'utf8'))).toEqual({
      greeting: 'Hallo {{name}}',
      items_one: 'Ein Artikel',
      items_other: '{{count}} Artikel',
    })
    const lock: unknown = JSON.parse(readFileSync(join(dir, '.lexaflow-lock.json'), 'utf8'))
    expect(lock).toMatchObject({
      version: 8,
      groups: {
        [JSON.stringify(['common', ['greeting']])]: { targets: { de: { valueHash: expect.any(String), origin: 'machine' } } },
        [JSON.stringify(['common', ['items_one']])]: { targets: { de: { valueHash: expect.any(String), origin: 'machine' } } },
        [JSON.stringify(['common', ['items_other']])]: { targets: { de: { valueHash: expect.any(String), origin: 'machine' } } },
      },
    })
  })

  describe('subscription provider', () => {
    function setup(options: {
      steps: Array<(request: AgentRunRequest) => AgentRunResult | Promise<AgentRunResult>>
      priceLookup: PriceLookup
      review?: boolean
    }) {
      const dir = mkdtempSync(join(tmpdir(), 'lexaflow-agent-engine-'))
      testDirs.push(dir)
      writeFileSync(join(dir, 'common.json'), JSON.stringify({ hello: 'Hello', bye: 'Goodbye' }))
      const ai: AiConfig = AiConfigSchema.parse({ provider: 'claude-code', review: options.review ?? false, batchSize: 1 })
      const translation: TranslationConfig = translationConfig({ concurrency: 4, retries: 2, failureMode: 'continue' })
      const runner = {
        preflight: vi.fn(async () => {}),
        run: vi.fn(async (request: AgentRunRequest) => {
          const step = options.steps.shift()
          if (!step) throw new Error('no scripted step')
          return step(request)
        }),
      }
      const definition = createSubscriptionDefinition('claude-code', runner, 'low')
      const adapter = new AiAdapter(ai, translation, {
        model: definition.createModel(ai, undefined),
        reviewModel: definition.createModel(ai, undefined),
        meta: definition.meta,
        priceLookup: options.priceLookup,
      })
      const config = testConfig({
        sourceLocale: 'en',
        targetLocales: ['de'],
        sourceFiles: ['common.json'],
        outputFormat: 'i18next',
        outputDir: join(dir, 'output'),
        lockFile: join(dir, '.lexaflow-lock.json'),
        interpolation: { prefix: '{{', suffix: '}}' },
        contextSeparator: ' > ',
        output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false },
        watch: { debounce: 500 },
        translation,
        validation: {
          keyCollisions: true,
          crossFileCollisions: true,
          requiredSuffixes: [],
          orphanedKeys: 'ignore',
          dollarCheck: true,
          consistentInterpolation: true,
        },
        adapter: 'ai',
        ai,
      })
      return { dir, runner, run: (maxCost?: number) => runPipeline(
        { config, adapter, sources: [{ file: 'common.json', namespace: 'common' }], cwd: dir },
        maxCost === undefined ? {} : { maxCost },
      ) }
    }

    function echo(text: string, extra: Partial<AgentRunResult> = {}) {
      return (request: AgentRunRequest): AgentRunResult => {
        const payload = z.object({ items: z.array(z.object({ id: z.string() })) }).parse(JSON.parse(request.prompt))
        return {
          text: JSON.stringify({ items: payload.items.map(item => ({ id: item.id, text })) }),
          finishReason: 'stop',
          usage: { inputTokens: 1500, outputTokens: 10 },
          ...extra,
        }
      }
    }

    it('translates with subscription billing and keeps running without price data under maxCost', async () => {
      let inFlight = 0
      let peak = 0
      const slow = (text: string) => async (request: AgentRunRequest) => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise(resolve => setTimeout(resolve, 5))
        inFlight--
        return echo(text)(request)
      }
      const { dir, runner, run } = setup({ steps: [slow('Übersetzt'), slow('Übersetzt')], priceLookup: () => null })
      const result = await run(5)

      expect(result.stopped).toBeUndefined()
      expect(result).toMatchObject({
        translated: 2,
        failed: 0,
        usage: { total: { requests: 2, costUsd: 0, billing: 'subscription' } },
      })
      expect(peak).toBeLessThanOrEqual(2)
      expect(runner.preflight).toHaveBeenCalledOnce()
      expect(JSON.parse(readFileSync(join(dir, 'output', 'de.json'), 'utf8'))).toEqual({ bye: 'Übersetzt', hello: 'Übersetzt' })
    })

    it('stops at list price when a price is known', async () => {
      const { runner, run } = setup({ steps: [echo('Übersetzt'), echo('Übersetzt')], priceLookup: () => 10 })
      const result = await run(5)
      expect(result.stopped).toMatchObject({ reason: 'budget', message: 'Estimate up to $26.00 exceeds budget $5.00; nothing sent' })
      expect(result.estimate?.total).toMatchObject({ costUsd: 0, paidEquivalentUsd: 20 })
      expect(runner.run).not.toHaveBeenCalled()
    })

    it('stops on a plan limit and keeps partial results', async () => {
      const { runner, run } = setup({
        steps: [
          echo('Übersetzt'),
          () => {
            throw new AgentError('plan-limit', 'five_hour', { resetAt: Date.now() + 3_600_000 })
          },
        ],
        priceLookup: () => 0.001,
      })
      const result = await run()
      expect(result.translated).toBe(1)
      expect(result.stopped).toMatchObject({ reason: 'quota' })
      expect(runner.run).toHaveBeenCalledTimes(2)
    })

    it('halts with a safe partial failure on tool use', async () => {
      const { dir, run } = setup({
        steps: [
          () => {
            throw new AgentError('tool-use', 'AI_AGENT_TOOL_USE: Claude Code attempted to use the tool "Bash"')
          },
          echo('Übersetzt'),
        ],
        priceLookup: () => 0.001,
      })
      const result = await run()
      expect(result).toMatchObject({ translated: 0, pending: 2, failed: 2, sourceFilesWritten: 0 })
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AI_AGENT_TOOL_USE', message: 'AI_AGENT_TOOL_USE' }))
      expect(JSON.stringify(result)).not.toContain('Claude Code attempted')
      expect(existsSync(join(dir, 'output', 'de.json'))).toBe(false)
      expect(existsSync(join(dir, '.lexaflow-lock.json'))).toBe(false)
    })
  })
})
