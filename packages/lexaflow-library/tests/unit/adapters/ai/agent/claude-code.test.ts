import { existsSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildClaudeEnv,
  claudeEffort,
  createClaudeCodeRunner,
} from '../../../../../src/adapters/ai/agent/claude-code.js'
import { AgentError } from '../../../../../src/adapters/ai/agent/errors.js'
import type { AgentRunRequest } from '../../../../../src/adapters/ai/agent/language-model.js'

interface QueryParams {
  prompt: unknown
  options: Record<string, unknown> & { cwd: string; env: Record<string, string> }
}

const sdk = vi.hoisted(() => ({
  calls: [] as QueryParams[],
  messages: [] as unknown[],
  thrown: undefined as Error | undefined,
  account: {} as Record<string, unknown>,
  close: vi.fn(),
  cwdExistedDuringRun: false,
  beforeMessages: vi.fn<() => Promise<void>>(),
  beforeAccount: vi.fn<() => Promise<void>>(),
}))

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
          await sdk.beforeMessages()
          for (const message of sdk.messages) yield message
          if (sdk.thrown) throw sdk.thrown
        },
      }
    },
  }
})

const schema = {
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
  sdk.messages = []
  sdk.thrown = undefined
  sdk.account = {}
  sdk.close.mockClear()
  sdk.cwdExistedDuringRun = false
  sdk.beforeMessages.mockReset()
  sdk.beforeAccount.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('claude-code runner run()', () => {
  it('returns structured output, usage, model id and list price', async () => {
    sdk.messages = [{ type: 'system', subtype: 'init' }, assistant([{ type: 'tool_use', name: 'StructuredOutput' }]), successResult()]
    const result = await createClaudeCodeRunner().run(request())
    expect(result).toEqual({
      text: JSON.stringify({ items: [{ id: '1', text: 'Hallo' }] }),
      usage: { inputTokens: 1360, outputTokens: 45, cacheReadTokens: 1200 },
      modelId: 'claude-haiku-5-5',
      listPriceUsd: 0.003,
    })
    expect(sdk.close).toHaveBeenCalledOnce()
  })

  it('passes the lockdown options', async () => {
    sdk.messages = [successResult()]
    await createClaudeCodeRunner().run(request())
    const call = sdk.calls[0]
    if (!call) throw new Error('query was not called')
    const { options, prompt } = call
    expect(prompt).toBe('{"items":[]}')
    const { cwd, env, abortController, ...rest } = options
    expect(rest).toEqual({
      tools: [],
      skills: [],
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: [],
      plugins: [],
      hooks: {},
      settings: { disableAllHooks: true },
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
      'DISABLE_UPDATES',
      'HOME',
      'LANG',
      'PATH',
    ])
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

  it('maps a rejected rate limit event to plan-limit with resetAt in ms', async () => {
    sdk.messages = [
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_800_000_000, rateLimitType: 'five_hour' } },
      successResult(),
    ]
    await expect(createClaudeCodeRunner().run(request())).rejects.toMatchObject({
      kind: 'plan-limit',
      message: 'five_hour',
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
    sdk.account = { apiProvider: 'firstParty', subscriptionType: 'max' }
    await expect(createClaudeCodeRunner().preflight()).resolves.toBeUndefined()
    expect(sdk.close).toHaveBeenCalledOnce()
    const params = sdk.calls[0]
    expect(typeof params?.prompt).toBe('object')
    expect(params?.options).toMatchObject({ tools: [], settingSources: [], persistSession: false, mcpServers: {} })
    expect(Object.keys(params?.options.env ?? {})).not.toContain('ANTHROPIC_API_KEY')
  })

  it('stops a held account lookup at the original deadline and can retry', async () => {
    vi.useFakeTimers()
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    sdk.account = { apiProvider: 'firstParty', subscriptionType: 'max' }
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
    [{ apiProvider: 'bedrock', subscriptionType: 'max' }],
  ])('fails with auth for %o', async account => {
    sdk.account = account
    await expect(createClaudeCodeRunner().preflight()).rejects.toMatchObject({ kind: 'auth' })
    expect(sdk.close).toHaveBeenCalledOnce()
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
      https_proxy: 'http://proxy:3128',
      SSL_CERT_FILE: '/ca.pem',
      LANG: 'C.UTF-8',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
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
