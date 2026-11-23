import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildCodexEnv,
  CODEX_DISABLED_FEATURES,
  checkLoginStatus,
  codexReasoningEffort,
  createCodexRunner,
  parseResetAt,
  resolveCodexBinary,
  type CommandOutcome,
} from '../../../../../src/adapters/ai/agent/codex.js'
import { AgentError } from '../../../../../src/adapters/ai/agent/errors.js'
import { getUsageObservations } from '../../../../../src/adapters/ai/usage.js'
import { BudgetExhaustedError, QuotaExhaustedError } from '../../../../../src/adapters/ai/errors.js'
import { ExecutionStoppedError } from '../../../../../src/core/execution-control.js'
import type { AgentRunRequest } from '../../../../../src/adapters/ai/agent/language-model.js'

interface CodexCall {
  options: { env: Record<string, string>; config: Record<string, unknown> }
  threads: { options: Record<string, unknown> & { workingDirectory: string }; runs: { prompt: string; turn: Record<string, unknown> }[] }[]
}

const sdk = vi.hoisted(() => {
  const calls: CodexCall[] = []
  const results: (unknown[] | Error)[] = []
  return {
    calls,
    results,
    cwdExistedDuringRun: false,
    eventsAfterAbort: 0,
    beforeEvents: vi.fn<(signal?: AbortSignal) => Promise<void>>(),
    afterEvent: vi.fn<(event: unknown) => Promise<void>>(),
  }
})

vi.mock('@openai/codex-sdk', async () => {
  const { existsSync: exists } = await import('node:fs')
  class Codex {
    private readonly call: CodexCall
    constructor(options: CodexCall['options']) {
      this.call = { options, threads: [] }
      sdk.calls.push(this.call)
    }
    startThread(options: CodexCall['threads'][number]['options']) {
      const thread: CodexCall['threads'][number] = { options, runs: [] }
      this.call.threads.push(thread)
      return {
        runStreamed: async (prompt: string, turn: Record<string, unknown> & { signal?: AbortSignal }) => {
          thread.runs.push({ prompt, turn })
          sdk.cwdExistedDuringRun = exists(options.workingDirectory)
          const result = sdk.results.shift()
          if (!result) throw new Error('no scripted result')
          if (result instanceof Error) throw result
          const scripted = result
          async function* events() {
            await sdk.beforeEvents(turn.signal)
            for (const event of scripted) {
              if (turn.signal?.aborted) sdk.eventsAfterAbort++
              yield event
              await sdk.afterEvent(event)
            }
          }
          return { events: events() }
        },
      }
    }
  }
  return { Codex }
})

const FINAL = JSON.stringify({ items: [{ id: '1', text: 'Hallo' }] })
const schema: AgentRunRequest['jsonSchema'] = { type: 'object', properties: { items: { type: 'array' } } }

function completed(item: Record<string, unknown>): Record<string, unknown> {
  return { type: 'item.completed', item }
}

const USAGE = {
  input_tokens: 12_000,
  cached_input_tokens: 11_000,
  cache_write_input_tokens: 0,
  output_tokens: 50,
  reasoning_output_tokens: 10,
}

function turn(options: { finalResponse?: string; usage?: unknown; items?: Record<string, unknown>[] } = {}): unknown[] {
  const items = options.items ?? [
    { id: 'e', type: 'error', message: 'Code Mode is unavailable because code-mode host is disabled' },
    { id: 'r', type: 'reasoning', text: 'thinking' },
    { id: 'm', type: 'agent_message', text: options.finalResponse ?? FINAL },
  ]
  return [
    { type: 'thread.started', thread_id: 't' },
    { type: 'turn.started' },
    ...items.map(completed),
    ...(options.usage === null ? [] : [{ type: 'turn.completed', usage: options.usage ?? USAGE }]),
  ]
}

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    instructions: 'Translate.',
    prompt: '{"items":[]}',
    jsonSchema: schema,
    model: 'gpt-6-luna',
    reasoning: 'low',
    ...overrides,
  }
}

function lastCall(): CodexCall {
  const call = sdk.calls.at(-1)
  if (!call) throw new Error('Codex was not constructed')
  return call
}

function lastThread(): CodexCall['threads'][number] {
  const thread = lastCall().threads.at(-1)
  if (!thread) throw new Error('no thread started')
  return thread
}

beforeEach(() => {
  vi.stubEnv('HOME', '/synthetic-codex-unit-home')
  sdk.calls.length = 0
  sdk.results = []
  sdk.cwdExistedDuringRun = false
  sdk.eventsAfterAbort = 0
  sdk.beforeEvents.mockReset()
  sdk.afterEvent.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('CODEX_DISABLED_FEATURES', () => {
  it('is frozen and matches the spec list', () => {
    expect(Object.isFrozen(CODEX_DISABLED_FEATURES)).toBe(true)
    expect(CODEX_DISABLED_FEATURES).toEqual(
      'shell_tool unified_exec unified_exec_tty multi_agent multi_agent_v2 apps tool_suggest image_generation fast_mode ultrafast_mode realtime_conversation goals cli_daybreak guardian_approval guardian_reuse_parent_compaction computer_use browser_use browser_use_external browser_use_full_cdp_access browser_annotation_api in_app_browser code_mode_host code_mode_interrupt code_mode_only_strict_3p_tools code_mode_host_grpc code_mode_host_output_truncation hooks shell_snapshot view_image sleep_tool skill_mcp_dependency_install skill_search mentions_v2 remote_plugin plugin_sharing daemon_auto_start in_app_local_automation in_app_chat in_app_dictation in_app_updates in_app_voice worktrees workspace_dependencies auth_elicitation tool_call_mcp_elicitation unbounded_connection_retries tui_workspace'.split(
        ' ',
      ),
    )
  })
})

describe('codex runner run()', () => {
  it('returns the final response and usage', async () => {
    sdk.results = [turn()]
    const result = await createCodexRunner().run(request())
    expect(result).toEqual({
      text: FINAL,
      usage: { inputTokens: 12_000, outputTokens: 50, cacheReadTokens: 11_000 },
      observations: [{ inputTokens: 12000, outputTokens: 50, cacheReadTokens: 11000 }],
      finishReason: 'stop',
      rawFinishReason: 'turn.completed',
    })
  })

  it('keeps missing turn measurements unknown and requested model unobserved', async () => {
    sdk.results = [turn({ usage: null })]
    const result = await createCodexRunner().run(request())
    expect(result.usage).toEqual({ inputTokens: null, outputTokens: null, cacheReadTokens: null })
    expect(result).not.toHaveProperty('modelId')
    expect(result.observations).toEqual([{ inputTokens: null, outputTokens: null, cacheReadTokens: null }])
  })

  it('keeps known zero and partial turn measurements distinct', async () => {
    sdk.results = [turn({ usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 } })]
    await expect(createCodexRunner().run(request())).resolves.toMatchObject({ usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } })
    sdk.results = [turn({ usage: { input_tokens: 9 } })]
    await expect(createCodexRunner().run(request())).resolves.toMatchObject({ usage: { inputTokens: 9, outputTokens: null, cacheReadTokens: null } })
  })

  it('retains prior turn measurements on later error and marks the unmeasured turn unknown', async () => {
    sdk.results = [[...turn(), { type: 'turn.started' }, { type: 'turn.failed', error: { message: 'stream disconnected' } }]]
    const error: unknown = await createCodexRunner().run(request()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'transient' })
    expect({ observations: getUsageObservations(error) }).toMatchObject({ observations: [
      { inputTokens: 12000, outputTokens: 50, cacheReadTokens: 11000 },
      { inputTokens: null, outputTokens: null, cacheReadTokens: null },
    ] })
  })

  it('retains completion usage when empty output is rejected', async () => {
    sdk.results = [turn({ finalResponse: '' })]
    const error: unknown = await createCodexRunner().run(request()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'invalid-output' })
    expect(getUsageObservations(error)).toEqual([{ inputTokens: 12000, outputTokens: 50, cacheReadTokens: 11000 }])
  })

  it('does not count duplicate completion frames twice', async () => {
    sdk.results = [[...turn(), { type: 'turn.completed', usage: USAGE }]]
    const result = await createCodexRunner().run(request())
    expect(result.usage).toEqual({ inputTokens: 12000, outputTokens: 50, cacheReadTokens: 11000 })
    expect(result.observations).toHaveLength(1)
  })

  it('retains usage on cancellation without mutating the shared stop reason', async () => {
    const controller = new AbortController()
    const original = new ExecutionStoppedError('CANCELLED')
    sdk.results = [turn()]
    sdk.afterEvent.mockImplementation(async event => {
      if (typeof event === 'object' && event !== null && 'type' in event && event.type === 'turn.completed') controller.abort(original)
    })
    const error: unknown = await createCodexRunner().run(request({ abortSignal: controller.signal })).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ExecutionStoppedError)
    expect({ error, observations: getUsageObservations(error) }).toMatchObject({ error: { code: 'CANCELLED', stoppedAt: original.stoppedAt }, observations: [{ inputTokens: 12000, outputTokens: 50, cacheReadTokens: 11000 }] })
    expect(original).not.toHaveProperty('observations')
  })

  it('retains both completed turns while aggregating one runner call', async () => {
    sdk.results = [[...turn(), ...turn({ usage: { input_tokens: 3, output_tokens: 2, cached_input_tokens: 0 } })]]
    const result = await createCodexRunner().run(request())
    expect(result.usage).toEqual({ inputTokens: 12003, outputTokens: 52, cacheReadTokens: 11000 })
    expect(result.observations).toHaveLength(2)
  })

  it('retains unknown usage from a failed minimal-effort dispatch before fallback succeeds', async () => {
    sdk.results = [new Error("Unsupported value: 'minimal' is not supported for reasoning.effort with this model."), turn()]
    const result = await createCodexRunner().run(request({ reasoning: 'none' }))
    expect(result.usage).toEqual({ inputTokens: null, outputTokens: null, cacheReadTokens: null })
    expect(result.observations).toEqual([{ inputTokens: null, outputTokens: null, cacheReadTokens: null }, { inputTokens: 12000, outputTokens: 50, cacheReadTokens: 11000 }])
  })

  it('keeps prior completed usage but marks uncompleted late output unknown', async () => {
    sdk.results = [[...turn(), completed({ id: 'late', type: 'agent_message', text: FINAL })]]
    const result = await createCodexRunner().run(request())
    expect(result.finishReason).toBe('interrupted')
    expect(result.usage).toEqual({ inputTokens: null, outputTokens: null, cacheReadTokens: null })
    expect(result.observations).toEqual([{ inputTokens: 12000, outputTokens: 50, cacheReadTokens: 11000 }, { inputTokens: null, outputTokens: null, cacheReadTokens: null }])
  })

  it('passes the exact lockdown config and thread options', async () => {
    sdk.results = [turn()]
    const controller = new AbortController()
    await createCodexRunner().run(request({ abortSignal: controller.signal }))
    const { options } = lastCall()
    expect(options.config).toEqual({
      features: Object.fromEntries(CODEX_DISABLED_FEATURES.map(name => [name, false])),
      agents: { enabled: false },
      allow_login_shell: false,
      forced_login_method: 'chatgpt',
      notify: [],
      web_search: 'disabled',
      developer_instructions: 'Translate.',
    })
    expect(Object.keys(options).sort()).toEqual(['codexPathOverride', 'config', 'env'])
    const thread = lastThread()
    const { workingDirectory, ...rest } = thread.options
    expect(rest).toEqual({
      model: 'gpt-6-luna',
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      networkAccessEnabled: false,
      webSearchMode: 'disabled',
      skipGitRepoCheck: true,
      modelReasoningEffort: 'low',
    })
    expect(workingDirectory).toMatch(/lexaflow-codex-/)
    expect(sdk.cwdExistedDuringRun).toBe(true)
    expect(existsSync(workingDirectory)).toBe(false)
    expect(thread.runs).toEqual([{ prompt: '{"items":[]}', turn: { outputSchema: schema, signal: expect.any(AbortSignal) } }])
    const signal = thread.runs[0]?.turn.signal
    expect(signal instanceof AbortSignal && signal.aborted).toBe(false)
    controller.abort()
    expect(signal instanceof AbortSignal && signal.aborted).toBe(false)
  })

  it('calls beforeCleanup with the still-existing working directory, then removes it', async () => {
    sdk.results = [new Error('boom')]
    const seen: Array<{ cwd: string; existed: boolean }> = []
    await createCodexRunner({ beforeCleanup: cwd => void seen.push({ cwd, existed: existsSync(cwd) }) })
      .run(request())
      .catch(() => undefined)
    expect(seen).toEqual([{ cwd: dirname(lastThread().options.workingDirectory), existed: true }])
    expect(existsSync(seen[0]?.cwd ?? '')).toBe(false)
  })

  it('isolates startup homes and excludes API credentials', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-secret')
    vi.stubEnv('CODEX_API_KEY', 'sk-secret')
    vi.stubEnv('CODEX_HOME', '/elsewhere')
    sdk.results = [turn()]
    await createCodexRunner().run(request())
    const env = lastCall().options.env
    expect(env.CODEX_HOME).toContain(lastThread().options.workingDirectory)
    expect(env.CODEX_HOME).not.toBe('/elsewhere')
    expect(env).not.toHaveProperty('OPENAI_API_KEY')
    expect(env).not.toHaveProperty('CODEX_API_KEY')
  })

  it('omits developer instructions, model and effort when not given', async () => {
    sdk.results = [turn()]
    await createCodexRunner().run(request({ instructions: '', model: undefined, reasoning: 'provider-default' }))
    expect(lastCall().options.config).not.toHaveProperty('developer_instructions')
    expect(lastThread().options).not.toHaveProperty('model')
    expect(lastThread().options).not.toHaveProperty('modelReasoningEffort')
  })

  it('retains interrupted completion when the terminal event is absent', async () => {
    sdk.results = [turn({ usage: null })]
    const result = await createCodexRunner().run(request({ model: undefined }))
    expect(result).toEqual({ text: FINAL, usage: { inputTokens: null, outputTokens: null, cacheReadTokens: null }, observations: [{ inputTokens: null, outputTokens: null, cacheReadTokens: null }], finishReason: 'interrupted' })
  })

  it.each(['item.started', 'item.updated', 'item.completed'])('does not accept a late %s response after completion', async type => {
    sdk.results = [[completed({ id: 'm', type: 'agent_message', text: FINAL }), { type: 'turn.completed', usage: USAGE }, { type, item: { id: 'late', type: 'agent_message', text: FINAL } }]]
    await expect(createCodexRunner().run(request())).resolves.toMatchObject({ finishReason: 'interrupted', text: FINAL })
  })

  it('cannot borrow the prior turn response when a new completed turn has no response', async () => {
    sdk.results = [[...turn(), { type: 'turn.started' }, { type: 'turn.completed', usage: USAGE }]]
    await expect(createCodexRunner().run(request())).rejects.toMatchObject({ kind: 'invalid-output' })
  })

  it.each([
    new BudgetExhaustedError('budget'),
    new QuotaExhaustedError('quota', 'daily'),
    new ExecutionStoppedError('CANCELLED'),
    new ExecutionStoppedError('DEADLINE_EXCEEDED'),
  ])('preserves typed stop objects through runner catches: $name', async error => {
    sdk.results = [error]
    await expect(createCodexRunner().run(request())).rejects.toBe(error)
  })

  it('rejects a fatal stream error after a valid-looking response', async () => {
    sdk.results = [[completed({ id: 'm', type: 'agent_message', text: FINAL }), { type: 'error', message: 'stream interrupted' }]]
    await expect(createCodexRunner().run(request())).rejects.toMatchObject({ kind: 'transient' })
  })

  it('rejects a failed turn after a valid-looking response', async () => {
    sdk.results = [[completed({ id: 'm', type: 'agent_message', text: FINAL }), { type: 'turn.failed', error: { message: 'stream interrupted' } }]]
    await expect(createCodexRunner().run(request())).rejects.toMatchObject({ kind: 'transient' })
  })

  it.each([
    ['item.started', 'command_execution'],
    ['item.updated', 'file_change'],
    ['item.completed', 'mcp_tool_call'],
    ['item.started', 'web_search'],
  ])('aborts and throws tool-use on %s of a %s item', async (eventType, type) => {
    sdk.results = [
      [
        { type: 'turn.started' },
        { type: eventType, item: { id: 'x', type } },
        completed({ id: 'm', type: 'agent_message', text: FINAL }),
        { type: 'turn.completed', usage: USAGE },
      ],
    ]
    const error = await createCodexRunner().run(request()).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AgentError)
    expect(error).toMatchObject({ kind: 'tool-use' })
    const signal = lastThread().runs[0]?.turn.signal
    expect(signal instanceof AbortSignal && signal.aborted).toBe(true)
    expect(sdk.eventsAfterAbort).toBe(0)
  })

  it('reports tool-use rather than a retryable failure when the turn fails after tool activity', async () => {
    sdk.results = [
      [
        { type: 'item.started', item: { id: 'x', type: 'command_execution', command: 'id' } },
        { type: 'turn.failed', error: { message: 'stream disconnected' } },
      ],
    ]
    await expect(createCodexRunner().run(request())).rejects.toMatchObject({ kind: 'tool-use' })
  })

  it('refuses unknown native item types without echoing native data', async () => {
    sdk.results = [[{ type: 'item.started', item: { id: 'x', type: 'secret-future-tool-type' } }]]
    const error: unknown = await createCodexRunner().run(request()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'tool-use' })
    expect(String(error)).not.toContain('secret-future-tool-type')
  })

  it('maps a failed turn to a classified error', async () => {
    sdk.results = [[{ type: 'turn.failed', error: { message: "You've hit your usage limit." } }]]
    await expect(createCodexRunner().run(request())).rejects.toMatchObject({ kind: 'plan-limit' })
  })

  it('maps an empty final response to invalid-output', async () => {
    sdk.results = [turn({ finalResponse: '  ' })]
    await expect(createCodexRunner().run(request())).rejects.toMatchObject({ kind: 'invalid-output' })
  })

  it('maps a usage limit to plan-limit with a parsed reset time', async () => {
    sdk.results = [new Error("You've hit your usage limit. Upgrade to Pro or try again at Nov 13th, 2026 3:45 PM.")]
    const error = await createCodexRunner().run(request()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'plan-limit', resetAt: new Date(2026, 10, 13, 15, 45).getTime() })
  })

  it('maps a usage limit without a time to plan-limit without resetAt', async () => {
    sdk.results = [new Error("You've hit your usage limit.")]
    const error = await createCodexRunner().run(request()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'plan-limit' })
    expect(error instanceof AgentError && error.resetAt).toBeUndefined()
  })

  it.each([
    'Not logged in. Please run codex login',
    'Codex Exec exited with code 1: unexpected status 401 Unauthorized',
  ])('maps "%s" to auth', async message => {
    sdk.results = [new Error(message)]
    await expect(createCodexRunner().run(request())).rejects.toMatchObject({ kind: 'auth' })
  })

  it('maps an unknown model to model and names the setting', async () => {
    sdk.results = [new Error("The 'gpt-nope' model is not supported when using Codex with a ChatGPT account.")]
    const error = await createCodexRunner().run(request()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'model' })
    expect(error instanceof Error && error.message).toContain('ai.providers.codex.model')
  })

  it.each([
    'stream disconnected before completion',
    'model returned invalid JSON',
    'stream error from model: unknown error',
  ])('maps "%s" to transient', async message => {
    sdk.results = [new Error(message)]
    await expect(createCodexRunner().run(request())).rejects.toMatchObject({ kind: 'transient' })
  })

  it('refuses an already cancelled request before SDK dispatch', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(createCodexRunner().run(request({ abortSignal: controller.signal }))).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(sdk.calls).toHaveLength(0)
  })

  it('cancels an active SDK turn without fallback dispatch', async () => {
    const entered = Promise.withResolvers<AbortSignal | undefined>()
    sdk.results = [turn()]
    sdk.beforeEvents.mockImplementation(signal => {
      entered.resolve(signal)
      return new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
    })
    const controller = new AbortController()
    const running = createCodexRunner().run(request({ abortSignal: controller.signal }))
    const native = await entered.promise
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(native?.aborted).toBe(true)
    expect(sdk.calls).toHaveLength(1)
    expect(sdk.calls[0]?.threads).toHaveLength(1)
    expect(existsSync(sdk.calls[0]?.threads[0]?.options.workingDirectory ?? '')).toBe(false)
  })

  it('bounds a non-cooperative stream drain within the original shutdown budget', async () => {
    vi.useFakeTimers()
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    sdk.results = [turn()]
    sdk.beforeEvents.mockImplementation(() => { entered.resolve(); return held.promise })
    const controller = new AbortController()
    const running = createCodexRunner().run(request({ abortSignal: controller.signal, shutdownTimeoutMs: 20 }))
    const outcome = expect(running).rejects.toMatchObject({ code: 'CANCELLED' })
    await entered.promise
    controller.abort()
    await vi.advanceTimersByTimeAsync(20)
    await outcome
    held.resolve()
    expect(sdk.calls).toHaveLength(1)
  })

  it('retries once with low effort when minimal is rejected', async () => {
    sdk.results = [new Error("Unsupported value: 'minimal' is not supported for reasoning.effort with this model."), turn()]
    await createCodexRunner().run(request({ reasoning: 'none' }))
    expect(sdk.calls.map(call => call.threads[0]?.options.modelReasoningEffort)).toEqual(['minimal', 'low'])
  })

  it('remembers a rejected minimal effort per model and asks for low at once', async () => {
    sdk.results = [new Error("Unsupported value: 'minimal' is not supported for reasoning.effort with this model."), turn(), turn(), turn()]
    const runner = createCodexRunner()
    await runner.run(request({ reasoning: 'none' }))
    await runner.run(request({ reasoning: 'none' }))
    await runner.run(request({ reasoning: 'none', model: 'other-model' }))
    expect(sdk.calls.map(call => call.threads[0]?.options.modelReasoningEffort)).toEqual(['minimal', 'low', 'low', 'minimal'])
  })

  it('maps a missing SDK module to sdk-missing', async () => {
    const missing = Object.assign(new Error("Cannot find package '@openai/codex-sdk'"), { code: 'ERR_MODULE_NOT_FOUND' })
    const runner = createCodexRunner({ importSdk: () => Promise.reject(missing) })
    const error = await runner.run(request()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: 'sdk-missing' })
    expect(error instanceof Error && error.message).toContain('pnpm add -D @openai/codex-sdk')
    await expect(runner.preflight()).rejects.toMatchObject({ kind: 'sdk-missing' })
  })

  it('does not classify unrelated missing dependencies as missing Codex native startup', async () => {
    sdk.results = [new Error('Missing optional dependency @other/tool-linux-x64. Reinstall Codex: pnpm add -g @openai/codex@latest')]
    await expect(createCodexRunner().run(request())).rejects.toMatchObject({ kind: 'transient' })
  })
})

describe('codex runner preflight()', () => {
  it('passes for a ChatGPT login', async () => {
    const runner = createCodexRunner({ loginStatus: async () => ({ exitCode: 0, output: 'Logged in using ChatGPT\n' }) })
    await expect(runner.preflight()).resolves.toBeUndefined()
  })

  it('cancels held login readiness and permits a later independent check', async () => {
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<{ exitCode: number; output: string }>()
    const loginStatus = vi.fn<() => Promise<CommandOutcome>>()
      .mockImplementationOnce(() => { entered.resolve(); return held.promise })
      .mockResolvedValue({ exitCode: 0, output: 'Logged in using ChatGPT' })
    const runner = createCodexRunner({ loginStatus })
    const controller = new AbortController()
    const running = runner.preflight({ signal: controller.signal })
    await entered.promise
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(runner.preflight()).resolves.toBeUndefined()
    expect(loginStatus).toHaveBeenCalledTimes(2)
    held.resolve({ exitCode: 0, output: 'Logged in using ChatGPT' })
  })

  it.each([
    [{ exitCode: 1, output: 'Not logged in\n' }],
    [{ exitCode: 0, output: 'Logged in using an API key - sk-***\n' }],
    [{ exitCode: 0, output: 'something else\n' }],
  ])('fails with auth for %o', async outcome => {
    const runner = createCodexRunner({ loginStatus: async () => outcome })
    await expect(runner.preflight()).rejects.toMatchObject({ kind: 'auth' })
  })

  it('force-terminates an owned login child that ignores graceful cancellation', async () => {
    const fixtureRoot = join(process.cwd(), 'tests', '.tmp')
    await mkdir(fixtureRoot, { recursive: true })
    const fixture = await mkdtemp(join(fixtureRoot, 'codex-stop-'))
    const ready = join(fixture, 'ready')
    const binary = join(fixture, 'fake-codex.mjs')
    await writeFile(binary, `import {writeFileSync} from 'node:fs'; process.on('SIGTERM',()=>{}); writeFileSync(${JSON.stringify(ready)},String(process.pid)); setInterval(()=>{},1000);`)
    const controller = new AbortController()
    const running = createCodexRunner({ resolveBinary: () => binary }).preflight({ signal: controller.signal, shutdownTimeoutMs: 600 })
    const outcome = expect(running).rejects.toMatchObject({ code: 'CANCELLED' })
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true))
      const pid = Number(await readFile(ready, 'utf8'))
      expect(Number.isSafeInteger(pid) && pid > 0).toBe(true)
      controller.abort()
      await outcome
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      controller.abort()
      await running.catch(() => undefined)
      await rm(fixture, { recursive: true, force: true })
    }
  })

  it('treats a killed status command as transient', () => {
    expect(() => checkLoginStatus({ exitCode: null, output: '' })).toThrow(
      expect.objectContaining({ kind: 'transient' }),
    )
  })

  it('resolves the bundled codex binary from the SDK package', () => {
    const binary = resolveCodexBinary()
    expect(binary).toMatch(/@openai[\\/]codex[\\/]bin[\\/]codex\.js$/)
    expect(existsSync(binary)).toBe(true)
  })
})

describe('buildCodexEnv', () => {
  it('copies only login locations and basic process settings', () => {
    expect(buildCodexEnv({
      PATH: '/bin',
      HOME: '/h',
      OPENAI_API_KEY: 'x',
      CODEX_API_KEY: 'y',
      CODEX_HOME: '/c',
      LANG: 'de_DE.UTF-8',
    })).toEqual({
      PATH: '/bin',
      HOME: '/h',
      CODEX_HOME: '/c',
      LANG: 'de_DE.UTF-8',
    })
  })
})

describe('codexReasoningEffort', () => {
  it.each([
    ['none', 'minimal'],
    ['minimal', 'minimal'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
    ['max', 'max'],
    ['provider-default', undefined],
  ] as const)('maps %s to %s', (reasoning, effort) => {
    expect(codexReasoningEffort(reasoning)).toBe(effort)
  })
})

describe('parseResetAt', () => {
  const now = new Date(2026, 10, 12, 14, 0)

  it('parses a clock time later today', () => {
    expect(parseResetAt('Try again at 3:45 PM.', now)).toBe(new Date(2026, 10, 12, 15, 45).getTime())
  })

  it('rolls a past clock time to tomorrow', () => {
    expect(parseResetAt('try again at 9:15 AM', now)).toBe(new Date(2026, 10, 13, 9, 15).getTime())
  })

  it('returns undefined for unparseable text', () => {
    expect(parseResetAt('try again later', now)).toBeUndefined()
    expect(parseResetAt('try again at some point', now)).toBeUndefined()
  })
})
