import { existsSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildClaudeEnv,
  claudeEffort,
  createClaudeCodeRunner,
} from '../../../../../src/adapters/ai/agent/claude-code.js'
import { AgentError } from '../../../../../src/adapters/ai/agent/errors.js'
import { getUsageObservations } from '../../../../../src/adapters/ai/usage.js'
import { BudgetExhaustedError, QuotaExhaustedError } from '../../../../../src/adapters/ai/errors.js'
import { ExecutionStoppedError } from '../../../../../src/core/execution-control.js'
import type { AgentRunRequest } from '../../../../../src/adapters/ai/agent/language-model.js'

interface QueryParams {
  prompt: unknown
  options: Record<string, unknown> & { cwd: string; env: Record<string, string> }
}

function isAsyncPrompt(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value && typeof value[Symbol.asyncIterator] === 'function'
}

interface SdkState {
  calls: QueryParams[]
  prompts: unknown[]
  messages: unknown[]
  thrown: Error | undefined
  account: Record<string, unknown>
}

const sdk = vi.hoisted(() => {
  const state: SdkState = { calls: [], prompts: [], messages: [], thrown: undefined, account: {} }
  return {
    ...state,
    close: vi.fn(),
    cwdExistedDuringRun: false,
    beforeMessages: vi.fn<() => Promise<void>>(),
    beforeAccount: vi.fn<() => Promise<void>>(),
    afterMessage: vi.fn<(message: unknown) => Promise<void>>(),
  }
})

vi.mock('@anthropic-ai/claude-agent-sdk', async () => {
  const { existsSync: exists } = await import('node:fs')
  return {
    query: (params: QueryParams) => {
      sdk.calls.push(params)
      return {
        close: sdk.close,
        accountInfo: async () => { await sdk.beforeAccount(); return sdk.account },
        async *[Symbol.asyncIterator]() {
          sdk.cwdExistedDuringRun = exists(params.options.cwd)
          if (isAsyncPrompt(params.prompt)) {
            for await (const message of params.prompt) sdk.prompts.push(message)
          }
          await sdk.beforeMessages()
          for (const message of sdk.messages) {
            yield message
            await sdk.afterMessage(message)
          }
          if (sdk.thrown) throw sdk.thrown
        },
      }
    },
  }
})

const schema: AgentRunRequest['jsonSchema'] = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: { items: { type: 'array' } },
}

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    instructions: 'Translate.',
    prompt: '{"items":[]}',
    jsonSchema: schema,
    model: 'claude-haiku-5-5',
    reasoning: 'none',
    ...overrides,
  }
}

function successResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    stop_reason: 'end_turn',
    terminal_reason: 'completed',
    result: '',
    structured_output: { items: [{ id: '1', text: 'Hallo' }] },
    modelUsage: {
      'claude-haiku-5-5': {
        inputTokens: 100,
        outputTokens: 40,
        cacheReadInputTokens: 1200,
        cacheCreationInputTokens: 50,
        costUSD: 0.002,
      },
      'claude-sonnet-5-5': {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0.001,
      },
    },
    errors: [],
    ...overrides,
  }
}

function assistant(content: unknown[], error?: string): Record<string, unknown> {
  return { type: 'assistant', message: { content }, parent_tool_use_id: null, ...(error ? { error } : {}) }
}

beforeEach(() => {
  sdk.calls.length = 0
  sdk.prompts.length = 0
  sdk.messages = []
  sdk.thrown = undefined
  sdk.account = { apiProvider: 'firstParty', subscriptionType: 'max', apiKeySource: 'none' }
  sdk.close.mockClear()
  sdk.cwdExistedDuringRun = false
  sdk.beforeMessages.mockReset()
  sdk.beforeAccount.mockReset()
  sdk.afterMessage.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('claude-code runner run()', () => {
  it('returns structured output and retains all measured model identities', async () => {
    sdk.messages = [{ type: 'system', subtype: 'init', apiKeySource: 'none', tools: ['StructuredOutput'], mcp_servers: [] }, assistant([{ type: 'tool_use', name: 'StructuredOutput' }]), successResult()]
    const result = await createClaudeCodeRunner().run(request())
    expect(result).toEqual({
      text: JSON.stringify({ items: [{ id: '1', text: 'Hallo' }] }),
      usage: { inputTokens: 1360, outputTokens: 45, cacheReadTokens: 1200 },
      observations: [
        { modelId: 'claude-haiku-5-5', inputTokens: 1350, outputTokens: 40, cacheReadTokens: 1200, noCacheTokens: 100, cacheWriteTokens: 50, listPriceUsd: 0.002 },
        { modelId: 'claude-sonnet-5-5', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, noCacheTokens: 10, cacheWriteTokens: 0, listPriceUsd: 0.001 },
      ],
      listPriceUsd: 0.003,
      finishReason: 'stop',
      rawFinishReason: 'end_turn',
    })
    expect(sdk.close).toHaveBeenCalledOnce()
  })

  it.each([
    { subtype: 'error_max_budget_usd' },
    { terminal_reason: 'blocking_limit' },
    { subtype: 'error_max_structured_output_retries' },
    { subtype: 'error_during_execution', errors: ['stream failed'] },
    { is_error: true, result: 'Not logged in' },
  ])('preserves every measured model before classifying %o', async failure => {
    sdk.messages = [successResult(failure)]
    const error: unknown = await createClaudeCodeRunner().run(request()).catch((caught: unknown) => caught)
    expect({ observations: getUsageObservations(error) }).toMatchObject({ observations: [
      { modelId: 'claude-haiku-5-5', inputTokens: 1350, outputTokens: 40, cacheReadTokens: 1200, noCacheTokens: 100, cacheWriteTokens: 50, listPriceUsd: 0.002 },
      { modelId: 'claude-sonnet-5-5', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, noCacheTokens: 10, cacheWriteTokens: 0, listPriceUsd: 0.001 },
    ] })
  })

  it('keeps absent measurements unknown and explicit zero measurements zero', async () => {
    sdk.messages = [successResult({ modelUsage: {} })]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({
      usage: { inputTokens: null, outputTokens: null, cacheReadTokens: null },
      observations: [{ inputTokens: null, outputTokens: null, cacheReadTokens: null }],
    })
    sdk.messages = [successResult({ modelUsage: { actual: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 } } })]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({
      modelId: 'actual', listPriceUsd: 0,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    })
  })

  it('retains known fields and independent price when another field is absent', async () => {
    sdk.messages = [successResult({ modelUsage: { actual: { inputTokens: 3, outputTokens: 7, cacheReadInputTokens: 0, costUSD: 0.002 } } })]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({
      modelId: 'actual', listPriceUsd: 0.002,
      usage: { inputTokens: null, outputTokens: 7, cacheReadTokens: 0 },
      observations: [{ modelId: 'actual', inputTokens: null, outputTokens: 7, cacheReadTokens: 0, noCacheTokens: 3, cacheWriteTokens: null, listPriceUsd: 0.002 }],
    })
  })

  it('uses the latest cumulative result once rather than summing repeated frames', async () => {
    sdk.messages = [successResult(), successResult()]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({
      usage: { inputTokens: 1360, outputTokens: 45, cacheReadTokens: 1200 },
      observations: [expect.objectContaining({ modelId: 'claude-haiku-5-5' }), expect.objectContaining({ modelId: 'claude-sonnet-5-5' })],
    })
  })

  it('preserves observed usage on a later stream failure without changing typed identity', async () => {
    const original = new QuotaExhaustedError('quota', 'daily')
    sdk.messages = [successResult()]
    sdk.thrown = original
    const error: unknown = await createClaudeCodeRunner().run(request()).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(QuotaExhaustedError)
    expect({ error, observations: getUsageObservations(error) }).toMatchObject({ error: { kind: 'daily' }, observations: [expect.objectContaining({ inputTokens: 1350 }), expect.objectContaining({ inputTokens: 10 })] })
    expect(original).not.toHaveProperty('observations')
  })

  it('preserves cancellation observations without mutating the shared stop reason', async () => {
    const controller = new AbortController()
    const original = new ExecutionStoppedError('CANCELLED')
    sdk.messages = [successResult()]
    sdk.afterMessage.mockImplementation(async () => { controller.abort(original) })
    const error: unknown = await createClaudeCodeRunner().run(request({ abortSignal: controller.signal })).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ExecutionStoppedError)
    expect({ error, observations: getUsageObservations(error) }).toMatchObject({ error: { code: 'CANCELLED', stoppedAt: original.stoppedAt }, observations: [expect.objectContaining({ inputTokens: 1350 }), expect.objectContaining({ inputTokens: 10 })] })
    expect(original).not.toHaveProperty('observations')
  })

  it('retains partial assistant evidence before refusing tool activity', async () => {
    const message = {
      ...assistant([{ type: 'tool_use', name: 'Bash' }]),
      message: { id: 'a', model: 'actual', stop_reason: null, content: [{ type: 'tool_use', name: 'Bash' }], usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }
    sdk.messages = [message]
    const error: unknown = await createClaudeCodeRunner().run(request()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'tool-use' })
    expect({ observations: getUsageObservations(error) }).toMatchObject({ observations: [
        { modelId: 'actual', inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, noCacheTokens: 5, cacheWriteTokens: 0 },
        { inputTokens: null, outputTokens: null, cacheReadTokens: null },
      ],
    })
  })

  it('deduplicates repeated partial assistant frames by message id', async () => {
    const frame = { type: 'assistant', parent_tool_use_id: null, message: { id: 'a', model: 'actual', stop_reason: null, content: [], usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }
    sdk.messages = [frame, frame, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }]
    const error: unknown = await createClaudeCodeRunner().run(request()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'plan-limit' })
    expect(getUsageObservations(error)).toEqual([{ modelId: 'actual', inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, noCacheTokens: 5, cacheWriteTokens: 0 }, { inputTokens: null, outputTokens: null, cacheReadTokens: null }])
  })

  it('keeps later partial evidence after an earlier cumulative result', async () => {
    const frame = { type: 'assistant', parent_tool_use_id: null, message: { id: 'a', model: 'actual', stop_reason: null, content: [], usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }
    sdk.messages = [successResult(), frame]
    sdk.thrown = new Error('disconnected')
    const error: unknown = await createClaudeCodeRunner().run(request()).catch((caught: unknown) => caught)
    expect(getUsageObservations(error)).toEqual([
      { modelId: 'claude-haiku-5-5', inputTokens: 1350, outputTokens: 40, cacheReadTokens: 1200, noCacheTokens: 100, cacheWriteTokens: 50, listPriceUsd: 0.002 },
      { modelId: 'claude-sonnet-5-5', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, noCacheTokens: 10, cacheWriteTokens: 0, listPriceUsd: 0.001 },
      { modelId: 'actual', inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, noCacheTokens: 5, cacheWriteTokens: 0 },
      { inputTokens: null, outputTokens: null, cacheReadTokens: null },
    ])
  })

  it.each([undefined, '/synthetic/xdg'])('passes the lockdown options with XDG_CONFIG_HOME=%s', async (configHome) => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined)
    vi.stubEnv('XDG_CONFIG_HOME', configHome)
    sdk.messages = [successResult()]
    await createClaudeCodeRunner().run(request())
    const call = sdk.calls[0]
    if (!call) throw new Error('query was not called')
    const { options, prompt } = call
    expect(typeof prompt).toBe('object')
    expect(sdk.prompts).toEqual([{ type: 'user', message: { role: 'user', content: '{"items":[]}' }, parent_tool_use_id: null }])
    const { cwd, env, abortController, spawnClaudeCodeProcess, ...rest } = options
    expect(spawnClaudeCodeProcess).toBeTypeOf('function')
    expect(rest).toEqual({
      tools: [],
      skills: [],
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: [],
      plugins: [],
      hooks: {},
      settings: { disableAllHooks: true, syncClaudeAiSkills: false, syncClaudeAiPlugins: false, autoMemoryEnabled: false },
      permissionMode: 'dontAsk',
      permissionPrompts: 'none',
      enableFileCheckpointing: false,
      extraArgs: { 'disable-slash-commands': null },
      persistSession: false,
      systemPrompt: 'Translate.',
      model: 'claude-haiku-5-5',
      effort: 'low',
      maxTurns: 2,
      outputFormat: { type: 'json_schema', schema },
    })
    expect(abortController).toBeInstanceOf(AbortController)
    expect(cwd).toMatch(/lexaflow-claude-/)
    expect(sdk.cwdExistedDuringRun).toBe(true)
    expect(existsSync(cwd)).toBe(false)
    expect(Object.keys(env).sort()).toEqual([
      'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
      'CLAUDE_CODE_DISABLE_CLAUDE_MDS',
      'CLAUDE_CODE_MAX_RETRIES',
      'DISABLE_UPDATES',
      'HOME',
      'LANG',
      'MAX_STRUCTURED_OUTPUT_RETRIES',
      'PATH',
      ...(configHome === undefined ? [] : ['XDG_CONFIG_HOME']),
    ])
    expect(env.XDG_CONFIG_HOME).toBe(configHome)
  })

  it.each([
    ['max_tokens', 'length'],
    ['model_context_window_exceeded', 'length'],
    ['refusal', 'content-filter'],
    ['pause_turn', 'other'],
    ['future-stop-reason', 'other'],
    ['completed', 'other'],
  ])('preserves %s despite valid structured output', async (stopReason, finishReason) => {
    sdk.messages = [successResult({ stop_reason: stopReason })]
    const result = await createClaudeCodeRunner().run(request())
    expect(result.text).toBe(JSON.stringify({ items: [{ id: '1', text: 'Hallo' }] }))
    expect(result).toMatchObject({ finishReason, rawFinishReason: stopReason })
  })

  it('requires explicit completion when the native stop reason is absent', async () => {
    sdk.messages = [successResult({ stop_reason: null, terminal_reason: undefined })]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({ finishReason: 'interrupted' })
    sdk.messages = [successResult({ stop_reason: null })]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({ finishReason: 'stop', rawFinishReason: 'completed' })
  })

  it('preserves interrupted terminal states despite success-shaped output', async () => {
    sdk.messages = [successResult({ terminal_reason: 'aborted_streaming' })]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({ finishReason: 'interrupted', rawFinishReason: 'aborted_streaming' })
  })

  it.each(['blocking_limit', 'rapid_refill_breaker'])('preserves %s as a typed plan stop', async terminalReason => {
    sdk.messages = [successResult({ terminal_reason: terminalReason })]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'plan-limit' })
  })

  it.each([
    { subtype: 'error_max_budget_usd' },
    { terminal_reason: 'budget_exhausted' },
  ])('preserves native budget stops %o', async result => {
    sdk.messages = [successResult(result)]
    await expect(createClaudeCodeRunner().run(request())).rejects.toBeInstanceOf(BudgetExhaustedError)
  })

  it.each([
    new BudgetExhaustedError('budget'),
    new QuotaExhaustedError('quota', 'daily'),
    new ExecutionStoppedError('CANCELLED'),
    new ExecutionStoppedError('DEADLINE_EXCEEDED'),
  ])('preserves typed stop objects through runner catches: $name', async error => {
    sdk.thrown = error
    await expect(createClaudeCodeRunner().run(request())).rejects.toBe(error)
  })

  it('accepts the permitted structured-output tool completion', async () => {
    sdk.messages = [assistant([{ type: 'tool_use', name: 'StructuredOutput' }]), successResult({ stop_reason: 'tool_use', terminal_reason: undefined })]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({ finishReason: 'stop', rawFinishReason: 'tool_use' })
  })

  it('accepts authoritative completed structured output without a helper frame', async () => {
    sdk.messages = [successResult({ stop_reason: 'tool_use' })]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({ finishReason: 'stop', rawFinishReason: 'tool_use' })
  })

  it('permits a completed structured retry after an earlier token limit', async () => {
    sdk.messages = [assistant([], 'max_output_tokens'), assistant([{ type: 'tool_use', name: 'StructuredOutput' }]), successResult({ stop_reason: 'tool_use' })]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({ finishReason: 'stop', rawFinishReason: 'tool_use' })
  })

  it('refuses an incomplete tool finish without structured-tool evidence', async () => {
    sdk.messages = [successResult({ stop_reason: 'tool_use', terminal_reason: undefined })]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({ finishReason: 'tool-calls', rawFinishReason: 'tool_use' })
  })

  it('retains explicit assistant truncation instead of trusting valid JSON', async () => {
    sdk.messages = [{ ...assistant([{ type: 'text', text: 'partial' }]), aborted: true }, successResult()]
    await expect(createClaudeCodeRunner().run(request())).resolves.toMatchObject({ finishReason: 'interrupted' })
  })

  it('omits system prompt, model and effort when not given', async () => {
    sdk.messages = [successResult()]
    await createClaudeCodeRunner().run(request({ instructions: '', model: undefined, reasoning: 'provider-default' }))
    const options = sdk.calls[0]?.options ?? {}
    expect(options).not.toHaveProperty('systemPrompt')
    expect(options).not.toHaveProperty('model')
    expect(options).not.toHaveProperty('effort')
  })

  it('refuses an already cancelled request before SDK dispatch', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(createClaudeCodeRunner().run(request({ abortSignal: controller.signal }))).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(sdk.calls).toHaveLength(0)
  })

  it('holds the prompt until a subscription-only account is verified', async () => {
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    sdk.beforeAccount.mockImplementationOnce(() => { entered.resolve(); return held.promise })
    sdk.messages = [successResult()]
    const running = createClaudeCodeRunner().run(request())
    await entered.promise
    expect(sdk.prompts).toEqual([])
    held.resolve()
    await running
    expect(sdk.prompts).toHaveLength(1)
  })

  it.each(['ANTHROPIC_API_KEY', 'apiKeyHelper', '/login managed key'])('rejects API key source %s before sending a prompt', async apiKeySource => {
    sdk.account = { apiProvider: 'firstParty', subscriptionType: 'max', apiKeySource }
    sdk.messages = [successResult()]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'auth' })
    expect(sdk.prompts).toEqual([])
    expect(sdk.close).toHaveBeenCalledOnce()
  })

  it('snapshots request, schema, environment and runner options before import yields', async () => {
    const module = await import('@anthropic-ai/claude-agent-sdk')
    const importing = Promise.withResolvers<typeof module>()
    const jsonSchema: AgentRunRequest['jsonSchema'] = { type: 'object', properties: { initial: { type: 'string' } } }
    const input = request({ jsonSchema })
    const options = { importSdk: () => importing.promise, pathToClaudeCodeExecutable: '/synthetic/first.mjs' }
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/synthetic/first')
    sdk.messages = [successResult()]
    const running = createClaudeCodeRunner(options).run(input)
    input.prompt = 'changed prompt'
    input.instructions = 'changed instructions'
    input.model = 'changed-model'
    input.reasoning = 'high'
    const initial = jsonSchema.properties?.initial
    if (typeof initial !== 'object' || initial === null) throw new Error('initial schema is unavailable')
    initial.type = 'boolean'
    options.pathToClaudeCodeExecutable = '/synthetic/changed.mjs'
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/synthetic/changed')
    importing.resolve(module)
    await running
    expect(sdk.prompts).toEqual([{ type: 'user', message: { role: 'user', content: '{"items":[]}' }, parent_tool_use_id: null }])
    expect(sdk.calls[0]?.options).toMatchObject({
      systemPrompt: 'Translate.', model: 'claude-haiku-5-5', effort: 'low',
      pathToClaudeCodeExecutable: '/synthetic/first.mjs', env: { CLAUDE_CONFIG_DIR: '/synthetic/first' },
      outputFormat: { schema: { type: 'object', properties: { initial: { type: 'string' } } } },
    })
  })

  it.each([
    { apiKeySource: 'ANTHROPIC_API_KEY', tools: [], mcp_servers: [] },
    { apiKeySource: 'none', tools: ['Bash'], mcp_servers: [] },
    { apiKeySource: 'none', tools: [], mcp_servers: [{ name: 'hostile', status: 'connected' }] },
  ])('refuses unexpected initialized capabilities %o', async init => {
    sdk.messages = [{ type: 'system', subtype: 'init', ...init }, successResult()]
    await expect(createClaudeCodeRunner().run(request())).rejects.toBeInstanceOf(AgentError)
    expect(sdk.close).toHaveBeenCalledOnce()
  })

  it('keeps independent account admission and cancellation for concurrent calls', async () => {
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    sdk.beforeAccount.mockImplementationOnce(() => { entered.resolve(); return held.promise })
    sdk.messages = [successResult()]
    const controller = new AbortController()
    const runner = createClaudeCodeRunner()
    const first = runner.run(request({ abortSignal: controller.signal }))
    await entered.promise
    await expect(runner.run(request())).resolves.toMatchObject({ finishReason: 'stop' })
    controller.abort()
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(sdk.prompts).toHaveLength(1)
    expect(sdk.close).toHaveBeenCalledTimes(2)
    held.resolve()
  })

  it('aborts a held SDK query and closes it without transient mapping', async () => {
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    sdk.messages = [successResult()]
    sdk.beforeMessages.mockImplementation(() => { entered.resolve(); return held.promise })
    const controller = new AbortController()
    const running = createClaudeCodeRunner().run(request({ abortSignal: controller.signal }))
    await entered.promise
    const native = sdk.calls[0]?.options.abortController
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(native instanceof AbortController && native.signal.aborted).toBe(true)
    expect(sdk.close).toHaveBeenCalledOnce()
    expect(existsSync(sdk.calls[0]?.options.cwd ?? '')).toBe(false)
    held.resolve()
  })

  it('calls beforeCleanup with the still-existing working directory, then removes it', async () => {
    sdk.messages = [successResult()]
    const seen: Array<{ cwd: string; existed: boolean }> = []
    await createClaudeCodeRunner({ beforeCleanup: cwd => void seen.push({ cwd, existed: existsSync(cwd) }) }).run(request())
    expect(seen).toEqual([{ cwd: sdk.calls[0]?.options.cwd, existed: true }])
    expect(existsSync(seen[0]?.cwd ?? '')).toBe(false)
  })

  it('removes the temp dir when the run fails', async () => {
    sdk.thrown = new Error('boom')
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'transient' })
    expect(existsSync(sdk.calls[0]?.options.cwd ?? '')).toBe(false)
    expect(sdk.close).toHaveBeenCalledOnce()
  })

  it.each([
    [{ type: 'tool_use', name: 'Bash' }],
    [{ type: 'server_tool_use', name: 'web_search' }],
    [{ type: 'mcp_tool_use', name: 'read' }],
  ])('throws tool-use for %o', async block => {
    sdk.messages = [assistant([{ type: 'text', text: 'ok' }, block]), successResult()]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ name: 'AgentError', kind: 'tool-use' })
    expect(sdk.close).toHaveBeenCalledOnce()
  })

  it.each([
    { source: 'throw' },
    { source: 'result' },
    { source: 'tool' },
  ])('keeps secret sentinels out of mapped $source diagnostics', async ({ source }) => {
    const secret = 'SYNTHETIC_PRIVATE_SENTINEL'
    if (source === 'throw') sdk.thrown = new Error(`network failed ${secret}`)
    if (source === 'result') sdk.messages = [successResult({ subtype: 'error_during_execution', errors: [`stream failed ${secret}`] })]
    if (source === 'tool') sdk.messages = [assistant([{ type: 'tool_use', name: secret }])]
    const error: unknown = await createClaudeCodeRunner().run(request()).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AgentError)
    expect(error instanceof Error && error.message).not.toContain(secret)
  })

  it('maps a rejected rate limit event to plan-limit with resetAt in ms', async () => {
    sdk.messages = [
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_800_000_000, rateLimitType: 'five_hour' } },
      successResult(),
    ]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({
      kind: 'plan-limit',
      message: 'Claude Code reached its plan limit',
      resetAt: 1_800_000_000_000,
    })
  })

  it('maps an assistant rate_limit error to plan-limit using the last reset time', async () => {
    sdk.messages = [
      { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: 1_800_000_100 } },
      assistant([{ type: 'text', text: 'limit' }], 'rate_limit'),
    ]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({
      kind: 'plan-limit',
      resetAt: 1_800_000_100_000,
    })
  })

  it.each(['authentication_failed', 'billing_error', 'verification_required', 'cloud_credential_error'])('maps assistant error %s to auth', async error => {
    sdk.messages = [assistant([], error)]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'auth' })
  })

  it('maps "Not logged in" result text to auth', async () => {
    sdk.messages = [successResult({ is_error: true, result: 'Not logged in · Please run /login', structured_output: undefined })]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'auth' })
  })

  it('maps a thrown "Not logged in" error to auth', async () => {
    sdk.thrown = new Error('Claude Code process exited: Not logged in')
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'auth' })
  })

  it('maps an OAuth refresh network failure to transient', async () => {
    sdk.thrown = new Error('Failed to refresh OAuth token: ECONNRESET')
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'transient' })
  })

  it('maps an expired OAuth token to auth', async () => {
    sdk.thrown = new Error('OAuth token has expired. Please run /login')
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'auth' })
  })

  it('maps an unknown model to model', async () => {
    sdk.messages = [assistant([], 'model_not_found')]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'model' })
    sdk.messages = [successResult({ is_error: true, result: "There's an issue with the selected model (claude-nope)." })]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'model' })
  })

  it('maps structured output retries exhaustion to invalid-output', async () => {
    sdk.messages = [successResult({ subtype: 'error_max_structured_output_retries' })]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'invalid-output' })
  })

  it('maps a missing structured output to invalid-output', async () => {
    sdk.messages = [successResult({ structured_output: undefined })]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'invalid-output' })
  })

  it('maps other failures to transient', async () => {
    sdk.messages = [assistant([], 'overloaded')]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'transient' })
    sdk.messages = [successResult({ subtype: 'error_during_execution', errors: ['socket hang up'] })]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'transient' })
    sdk.messages = []
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({ kind: 'transient' })
  })

  it('maps a missing SDK module to sdk-missing with the install command', async () => {
    const missing = Object.assign(new Error("Cannot find package '@anthropic-ai/claude-agent-sdk'"), {
      code: 'ERR_MODULE_NOT_FOUND',
    })
    const runner = createClaudeCodeRunner({ importSdk: () => Promise.reject(missing) })
    const error = await runner.run(request()).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AgentError)
    expect(error).toMatchObject({ kind: 'sdk-missing' })
    expect(error instanceof Error && error.message).toContain('pnpm add -D @anthropic-ai/claude-agent-sdk')
    await expect(runner.preflight()).rejects.toMatchObject({ kind: 'sdk-missing' })
  })

  it('rethrows unrelated import failures', async () => {
    const broken = new Error('syntax error in module')
    const runner = createClaudeCodeRunner({ importSdk: () => Promise.reject(broken) })
    await expect(runner.run(request())).rejects.toBe(broken)
  })
})

describe('claude-code runner preflight()', () => {
  it('passes for a first-party subscription login and closes the query', async () => {
    sdk.account = { apiProvider: 'firstParty', subscriptionType: 'max', apiKeySource: 'none' }
    await expect(createClaudeCodeRunner().preflight()).resolves.toBeUndefined()
    expect(sdk.close).toHaveBeenCalledOnce()
    const params = sdk.calls[0]
    expect(typeof params?.prompt).toBe('object')
    expect(params?.options).toMatchObject({ tools: [], settingSources: [], persistSession: false, mcpServers: {} })
    expect(Object.keys(params?.options.env ?? {})).not.toContain('ANTHROPIC_API_KEY')
  })

  it('passes when the account reports no API key source at all', async () => {
    sdk.account = { apiProvider: 'firstParty', subscriptionType: 'max' }
    await expect(createClaudeCodeRunner().preflight()).resolves.toBeUndefined()
  })

  it('stops a held account lookup at the original deadline and can retry', async () => {
    vi.useFakeTimers()
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    sdk.account = { apiProvider: 'firstParty', subscriptionType: 'max', apiKeySource: 'none' }
    sdk.beforeAccount.mockImplementationOnce(() => { entered.resolve(); return held.promise })
    const runner = createClaudeCodeRunner()
    const running = runner.preflight({ deadlineAt: Date.now() + 100 })
    const outcome = expect(running).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' })
    await entered.promise
    await vi.advanceTimersByTimeAsync(100)
    await outcome
    expect(sdk.close).toHaveBeenCalledOnce()
    const native = sdk.calls[0]?.options.abortController
    expect(native instanceof AbortController && native.signal.aborted).toBe(true)
    held.resolve()
    await expect(runner.preflight()).resolves.toBeUndefined()
    expect(sdk.close).toHaveBeenCalledTimes(2)
  })

  it.each([
    [{}],
    [{ apiProvider: 'firstParty' }],
    [{ apiProvider: 'firstParty', subscriptionType: '' }],
    [{ apiProvider: 'firstParty', subscriptionType: '  ', apiKeySource: 'none' }],
    [{ apiProvider: 'firstParty', subscriptionType: 'max', apiKeySource: 'apiKeyHelper' }],
    [{ apiProvider: 'firstParty', subscriptionType: 'max', apiKeySource: '/login managed key' }],
    [{ apiProvider: 'bedrock', subscriptionType: 'max' }],
  ])('fails with auth for %o', async account => {
    sdk.account = account
    await expect(createClaudeCodeRunner().preflight()).rejects.toMatchObject({ kind: 'auth' })
    expect(sdk.close).toHaveBeenCalledOnce()
  })

  it('times out an unresponsive startup without submitting a message', async () => {
    vi.useFakeTimers()
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    sdk.beforeAccount.mockImplementationOnce(() => { entered.resolve(); return held.promise })
    const running = createClaudeCodeRunner().preflight()
    const outcome = expect(running).rejects.toMatchObject({ kind: 'transient' })
    await entered.promise
    await vi.advanceTimersByTimeAsync(30_000)
    await outcome
    expect(sdk.prompts).toEqual([])
    expect(sdk.close).toHaveBeenCalledOnce()
    held.resolve()
  })

  it('bounds SDK loading and never dispatches a late resolved import', async () => {
    const module = await import('@anthropic-ai/claude-agent-sdk')
    vi.useFakeTimers()
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<typeof module>()
    const runner = createClaudeCodeRunner({ importSdk: () => { entered.resolve(); return held.promise } })
    const running = runner.preflight()
    const outcome = expect(running).rejects.toMatchObject({ kind: 'transient' })
    await entered.promise
    await vi.advanceTimersByTimeAsync(30_000)
    await outcome
    held.resolve(module)
    await held.promise
    expect(sdk.calls).toEqual([])
  })

  it('maps a missing native executable separately from authentication', async () => {
    sdk.beforeAccount.mockRejectedValueOnce(Object.assign(new Error('spawn failed'), { code: 'ENOENT' }))
    await expect(createClaudeCodeRunner().preflight()).rejects.toMatchObject({ kind: 'cli-missing' })
  })

  it.each(['run', 'preflight'] as const)('classifies the pinned SDK missing-native error during %s', async operation => {
    sdk.beforeAccount.mockRejectedValueOnce(new Error('Native CLI binary for linux-x64 not found. Reinstall @anthropic-ai/claude-agent-sdk without --omit=optional, or set options.pathToClaudeCodeExecutable.'))
    const runner = createClaudeCodeRunner()
    const error: unknown = await (operation === 'run' ? runner.run(request()) : runner.preflight()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'cli-missing', message: 'AI_CLI_MISSING: Claude Code executable is unavailable' })
    expect(sdk.prompts).toEqual([])
  })

  it('does not classify unrelated native diagnostics as a missing Claude executable', async () => {
    sdk.beforeAccount.mockRejectedValueOnce(new Error('Native CLI binary for linux-x64 not found in a model response'))
    await expect(createClaudeCodeRunner().preflight()).rejects.toMatchObject({
      kind: 'transient', message: 'Claude Code account check failed',
    })
  })
})

describe('buildClaudeEnv', () => {
  it('copies only allow-listed variables', () => {
    const env = buildClaudeEnv({
      PATH: '/bin',
      HOME: '/home/u',
      ANTHROPIC_API_KEY: 'sk-secret',
      ANTHROPIC_BASE_URL: 'http://evil',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CONFIG_DIR: '/x',
      https_proxy: 'http://proxy:3128',
      SSL_CERT_FILE: '/ca.pem',
    })
    expect(env).toEqual({
      PATH: '/bin',
      HOME: '/home/u',
      CLAUDE_CONFIG_DIR: '/x',
      LANG: 'C.UTF-8',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_MAX_RETRIES: '0',
      MAX_STRUCTURED_OUTPUT_RETRIES: '1',
      DISABLE_UPDATES: '1',
    })
  })

  it('does not leak shell secrets into the SDK env', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-secret')
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'tok')
    sdk.messages = [successResult()]
    await createClaudeCodeRunner().run(request())
    const env = sdk.calls[0]?.options.env ?? {}
    expect(Object.keys(env).filter(key => key.startsWith('ANTHROPIC_'))).toEqual([])
    expect(env).not.toHaveProperty('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC')
  })

  it.each(['run', 'preflight'] as const)('disables nested native retries during %s despite inherited overrides', async operation => {
    vi.stubEnv('CLAUDE_CODE_MAX_RETRIES', '15')
    vi.stubEnv('MAX_STRUCTURED_OUTPUT_RETRIES', '20')
    vi.stubEnv('CLAUDE_CODE_RETRY_WATCHDOG', '1')
    sdk.messages = [successResult()]
    const runner = createClaudeCodeRunner()
    await (operation === 'run' ? runner.run(request()) : runner.preflight())
    const env = sdk.calls[0]?.options.env
    expect(env).toMatchObject({ CLAUDE_CODE_MAX_RETRIES: '0', MAX_STRUCTURED_OUTPUT_RETRIES: '1' })
    expect(env).not.toHaveProperty('CLAUDE_CODE_RETRY_WATCHDOG')
  })
})

describe('claudeEffort', () => {
  it.each([
    ['none', 'low'],
    ['minimal', 'low'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
    ['max', 'max'],
    ['provider-default', undefined],
  ] as const)('maps %s to %s', (reasoning, effort) => {
    expect(claudeEffort(reasoning)).toBe(effort)
  })
})
