import type { AccountInfo, EffortLevel, Options, Query, SDKMessage, SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { createExecutionControl, isExecutionStopped, type ExecutionControl, type ExecutionControlOptions } from '../../../core/execution-control.js'
import { BudgetExhaustedError, QuotaExhaustedError } from '../errors.js'
import { AgentError, type AgentErrorKind } from './errors.js'
import { agentUsageOf, measuredAgentNumber, unknownAgentUsage, type AgentReasoning, type AgentRunner, type AgentRunRequest, type AgentRunResult } from './language-model.js'
import { observeUsageError, type UsageObservation } from '../usage.js'
import { sumNullable } from '../../../core/usage.js'
import { baseAgentEnv, messageOf, sdkLoader, withTempDir, type WorkingDirectoryHook } from './shared.js'
import { createOwnedProcesses } from './owned-process.js'
import { createLogger } from '../../../utils/logger.js'

type ClaudeSdk = typeof import('@anthropic-ai/claude-agent-sdk')

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk'
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput'
const PREFLIGHT_TIMEOUT_MS = 30_000
const logger = createLogger('claude-code')

const JsonObjectSchema = z.record(z.string(), z.unknown())

type SdkImporter = () => Promise<ClaudeSdk>

function importSdk(): Promise<ClaudeSdk> {
  return import('@anthropic-ai/claude-agent-sdk')
}

export function buildClaudeEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    ...baseAgentEnv(source, ['CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']),
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_MAX_RETRIES: '0',
    // This native limit counts total attempts, including the initial output.
    MAX_STRUCTURED_OUTPUT_RETRIES: '1',
    DISABLE_UPDATES: '1',
  }
}

export function claudeEffort(reasoning: AgentReasoning): EffortLevel | undefined {
  switch (reasoning) {
    case 'provider-default':
      return undefined
    case 'none':
    case 'minimal':
    case 'low':
      return 'low'
    default:
      return reasoning
  }
}

function lockdownOptions(cwd: string, env: Record<string, string>): Options {
  return {
    tools: [],
    skills: [],
    mcpServers: {},
    strictMcpConfig: true,
    settingSources: [],
    plugins: [],
    hooks: {},
    settings: {
      disableAllHooks: true,
      syncClaudeAiSkills: false,
      syncClaudeAiPlugins: false,
      autoMemoryEnabled: false,
    },
    permissionMode: 'dontAsk',
    permissionPrompts: 'none',
    enableFileCheckpointing: false,
    extraArgs: { 'disable-slash-commands': null },
    persistSession: false,
    cwd,
    env,
  }
}

export function buildClaudeOptions(
  request: AgentRunRequest,
  cwd: string,
  abortController: AbortController,
  env: Record<string, string> = buildClaudeEnv(),
): Options {
  const effort = claudeEffort(request.reasoning)
  return {
    ...lockdownOptions(cwd, env),
    ...(request.instructions === '' ? {} : { systemPrompt: request.instructions }),
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(effort === undefined ? {} : { effort }),
    maxTurns: 2,
    outputFormat: { type: 'json_schema', schema: JsonObjectSchema.parse(request.jsonSchema) },
    abortController,
  }
}

const AUTH_ERRORS = new Set([
  'authentication_failed',
  'billing_error',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'cloud_credential_error',
])
const AUTH_TEXT = /not logged in|please run \/login|invalid api key|authentication[_ ]failed|oauth token (has )?(expired|revoked)/i
const MODEL_TEXT = /model.{0,80}(not found|not exist|not available|invalid|unknown)|issue with the selected model|unknown model/i
const PLAN_LIMIT_TEXT = /usage limit|hit your limit|limit reached/i

function classifyText(text: string): AgentErrorKind {
  if (AUTH_TEXT.test(text)) return 'auth'
  if (MODEL_TEXT.test(text)) return 'model'
  if (PLAN_LIMIT_TEXT.test(text)) return 'plan-limit'
  return 'transient'
}

interface RunState {
  resetAt?: number
  structuredToolUsed?: boolean
  assistantTruncated?: boolean
  observations?: UsageObservation[]
  resultIncomplete?: boolean
  assistantUsage: Map<string, UsageObservation>
}

function planLimitError(state: RunState, detail: string): AgentError {
  return new AgentError(
    'plan-limit',
    detail,
    state.resetAt === undefined ? {} : { resetAt: state.resetAt },
  )
}

function errorOfKind(kind: AgentErrorKind, state: RunState, diagnostic: string): AgentError {
  if (kind === 'plan-limit') return planLimitError(state, 'Claude Code reached its plan limit')
  if (kind === 'auth') return subscriptionAuthError()
  if (kind === 'model') return new AgentError(kind, 'Claude Code rejected the configured model')
  logger.debug(diagnostic)
  return new AgentError(kind, diagnostic)
}

function observeMessage(message: SDKMessage, state: RunState): void {
  if (message.type === 'result') {
    const entries = Object.entries(message.modelUsage ?? {})
    if (entries.length === 0) {
      state.resultIncomplete = true
      return
    }
    state.observations = entries.map(([modelId, usage]) => ({
      modelId,
      inputTokens: sumNullable(sumNullable(measuredAgentNumber(usage?.inputTokens), measuredAgentNumber(usage?.cacheReadInputTokens)), measuredAgentNumber(usage?.cacheCreationInputTokens)),
      outputTokens: measuredAgentNumber(usage?.outputTokens),
      noCacheTokens: measuredAgentNumber(usage?.inputTokens),
      cacheWriteTokens: measuredAgentNumber(usage?.cacheCreationInputTokens),
      cacheReadTokens: measuredAgentNumber(usage?.cacheReadInputTokens),
      ...(measuredAgentNumber(usage?.costUSD) === null ? {} : { listPriceUsd: measuredAgentNumber(usage?.costUSD) }),
    }))
    state.assistantUsage.clear()
    state.resultIncomplete = false
    return
  }
  if (message.type !== 'assistant' || message.message.usage === undefined || !message.message.id) return
  const { usage, model } = message.message
  state.assistantUsage.set(message.message.id, {
    ...(model === undefined ? {} : { modelId: model }),
    inputTokens: sumNullable(sumNullable(measuredAgentNumber(usage?.input_tokens), measuredAgentNumber(usage?.cache_read_input_tokens)), measuredAgentNumber(usage?.cache_creation_input_tokens)),
    outputTokens: measuredAgentNumber(usage?.output_tokens),
    noCacheTokens: measuredAgentNumber(usage?.input_tokens),
    cacheWriteTokens: measuredAgentNumber(usage?.cache_creation_input_tokens),
    cacheReadTokens: measuredAgentNumber(usage?.cache_read_input_tokens),
  })
}

function observationsOf(state: RunState): UsageObservation[] | undefined {
  if (state.assistantUsage.size === 0 && !state.resultIncomplete) return state.observations
  // Assistant frames are partial and can repeat; only a result establishes complete totals.
  return [...(state.observations ?? []), ...state.assistantUsage.values(), unknownAgentUsage()]
}

function inspectMessage(message: SDKMessage, state: RunState): void {
  if (message.type === 'system' && message.subtype === 'init') {
    if (message.apiKeySource !== undefined && message.apiKeySource !== 'none') throw subscriptionAuthError()
    if (message.tools.some(name => name !== STRUCTURED_OUTPUT_TOOL) || message.mcp_servers.length > 0) {
      throw new AgentError('tool-use', 'AI_AGENT_TOOL_USE: Claude Code enabled tools outside structured output')
    }
    return
  }
  if (message.type === 'rate_limit_event') {
    const info = message.rate_limit_info
    if (info.resetsAt !== undefined) state.resetAt = info.resetsAt * 1000
    if (info.status === 'rejected') throw planLimitError(state, 'Claude Code reached its plan limit')
    return
  }
  if (message.type !== 'assistant') return
  if (message.parent_tool_use_id === null) state.assistantTruncated = message.aborted === true || message.error === 'max_output_tokens'
  for (const block of message.message.content) {
    if (block.type.endsWith('tool_use') && !('name' in block && block.name === STRUCTURED_OUTPUT_TOOL)) {
      throw new AgentError('tool-use', 'AI_AGENT_TOOL_USE: Claude Code attempted to use an unexpected tool')
    }
    if (block.type === 'tool_use' && block.name === STRUCTURED_OUTPUT_TOOL) state.structuredToolUsed = true
  }
  const error = message.error
  if (error === undefined) return
  if (error === 'rate_limit') throw planLimitError(state, 'rate_limit')
  if (AUTH_ERRORS.has(error)) throw new AgentError('auth', `Claude Code is not usable with this login: ${error}`)
  if (error === 'model_not_found') throw new AgentError('model', 'Claude Code rejected the configured model')
  if (error === 'max_output_tokens') return
  const reason = error === 'invalid_request' || error === 'overloaded' || error === 'server_error' ? ` (${error})` : ''
  throw errorOfKind('transient', state, `Claude Code generation failed${reason}`)
}

function finishOf(result: SDKResultMessage, state: RunState): Pick<AgentRunResult, 'finishReason' | 'rawFinishReason'> {
  const terminal = result.terminal_reason
  if (state.assistantTruncated || terminal === 'aborted_streaming' || terminal === 'aborted_tools') {
    return { finishReason: 'interrupted', rawFinishReason: terminal ?? result.stop_reason ?? undefined }
  }
  if (terminal !== undefined && terminal !== 'completed') {
    return { finishReason: 'other', rawFinishReason: terminal }
  }
  if (result.stop_reason == null) {
    return terminal === 'completed' ? { finishReason: 'stop', rawFinishReason: terminal } : { finishReason: 'interrupted' }
  }
  const raw = result.stop_reason
  switch (raw) {
    case 'end_turn':
    case 'stop_sequence':
      return { finishReason: 'stop', rawFinishReason: raw }
    case 'tool_use':
      return { finishReason: state.structuredToolUsed || terminal === 'completed' ? 'stop' : 'tool-calls', rawFinishReason: raw }
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return { finishReason: 'length', rawFinishReason: raw }
    case 'refusal':
      return { finishReason: 'content-filter', rawFinishReason: raw }
    default:
      return { finishReason: 'other', rawFinishReason: raw }
  }
}

function toRunResult(result: SDKResultMessage, state: RunState): AgentRunResult {
  if (result.subtype === 'error_max_budget_usd' || result.terminal_reason === 'budget_exhausted') {
    throw new BudgetExhaustedError('Claude Code reached its request budget')
  }
  if (result.terminal_reason === 'blocking_limit' || result.terminal_reason === 'rapid_refill_breaker') {
    throw planLimitError(state, 'Claude Code reached its plan limit')
  }
  if (result.subtype === 'error_max_structured_output_retries') {
    throw new AgentError('invalid-output', 'Claude Code did not return output matching the schema')
  }
  if (result.subtype !== 'success') {
    const reason = result.terminal_reason
    const detail = reason === 'turn_setup_failed' || reason === 'model_error' || reason === 'api_error' ? ` (${reason})` : ''
    throw errorOfKind(classifyText(result.errors.join('\n')), state, `Claude Code generation failed${detail}`)
  }
  if (result.is_error) throw errorOfKind(classifyText(result.result), state, 'Claude Code generation failed')
  if (result.structured_output === undefined) {
    throw new AgentError('invalid-output', 'Claude Code returned no structured output')
  }

  return {
    text: JSON.stringify(result.structured_output),
    ...finishOf(result, state),
    ...agentUsageOf(observationsOf(state) ?? [unknownAgentUsage()]),
  }
}

async function consume(query: Query, state: RunState): Promise<AgentRunResult> {
  let result: SDKResultMessage | undefined
  // The owner closes native processes before the SDK's iterator-return grace period.
  const iterator = query[Symbol.asyncIterator]()
  while (true) {
    const next = await iterator.next()
    if (next.done) break
    const message = next.value
    observeMessage(message, state)
    inspectMessage(message, state)
    if (message.type === 'result') result = message
  }
  if (!result) throw errorOfKind('transient', state, 'Claude Code ended without a result')
  return toRunResult(result, state)
}

function mapThrown(error: unknown, phase: 'startup' | 'account check' | 'generation', nativeExit?: number | null): Error {
  if (error instanceof AgentError || error instanceof BudgetExhaustedError || error instanceof QuotaExhaustedError || isExecutionStopped(error)) return error
  const text = messageOf(error)
  const missingPinnedNative = /^Native CLI binary for [a-z0-9]+-[a-z0-9]+ not found\. Reinstall @anthropic-ai\/claude-agent-sdk without --omit=optional, or set options\.pathToClaudeCodeExecutable\.$/.test(text)
  if (z.object({ code: z.literal('ENOENT') }).safeParse(error).success || /Claude Code executable not found|ENOENT/i.test(text) || missingPinnedNative) {
    return new AgentError('cli-missing', 'AI_CLI_MISSING: Claude Code executable is unavailable')
  }
  const diagnostic = nativeExit === undefined ? `Claude Code ${phase} failed`
    : nativeExit === null ? `Claude Code native process exited during ${phase}`
      : `Claude Code native process exited with code ${nativeExit} during ${phase}`
  return errorOfKind(classifyText(text), { assistantUsage: new Map() }, diagnostic)
}

function subscriptionAuthError(): AgentError {
  return new AgentError(
    'auth',
    'AI_NOT_LOGGED_IN: Claude Code requires a Claude subscription login without an API key. Run "claude" and log in.',
  )
}

function checkSubscription(account: AccountInfo): void {
  // Claude Code 2.1.330 leaves `apiKeySource` out when no key is used; older versions report 'none'
  const usesApiKey = account.apiKeySource !== undefined && account.apiKeySource !== 'none'
  if (account.apiProvider !== 'firstParty' || !account.subscriptionType?.trim() || usesApiKey) {
    throw subscriptionAuthError()
  }
}

async function* admittedPrompt(prompt: string, admitted: Promise<boolean>, signal: AbortSignal): AsyncGenerator<SDKUserMessage> {
  if (!await admitted || signal.aborted) return
  yield { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null }
}

// oxlint-disable-next-line require-yield -- keeps the input stream open until abort without sending
async function* idlePrompt(signal: AbortSignal): AsyncGenerator<never> {
  if (signal.aborted) return
  await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string, control: ExecutionControl): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AgentError('transient', message)), ms)
  })
  try {
    return await control.wait(Promise.race([promise, timeout]))
  } finally {
    clearTimeout(timer)
  }
}

export interface ClaudeCodeRunnerOptions {
  importSdk?: SdkImporter
  pathToClaudeCodeExecutable?: string
  env?: NodeJS.ProcessEnv
  onProcess?: (pid: number, kind: 'native' | 'bridge') => void
  // Test seam: inspect the temp working directory after a run, before it is removed.
  beforeCleanup?: WorkingDirectoryHook
}

export function createClaudeCodeRunner(options: ClaudeCodeRunnerOptions = {}): AgentRunner {
  const loadSdk = sdkLoader(SDK_PACKAGE, 'claude-code', options.importSdk ?? importSdk)
  const { beforeCleanup, pathToClaudeCodeExecutable, onProcess } = options
  const sourceEnv = options.env === undefined ? undefined : { ...options.env }
  return {
    async run(request) {
      const control = createExecutionControl({ ...request, signal: request.abortSignal })
      const state: RunState = { assistantUsage: new Map() }
      try {
        control.throwIfStopped()
        const startupDeadline = Date.now() + PREFLIGHT_TIMEOUT_MS
        const input = { ...request, jsonSchema: structuredClone(request.jsonSchema) }
        const env = buildClaudeEnv(sourceEnv)
        const sdk = await withTimeout(loadSdk(), startupDeadline - Date.now(), 'Claude Code SDK did not load in time', control)
        return await withTempDir('lexaflow-claude-', async cwd => {
          control.throwIfStopped()
          const owned = createOwnedProcesses(control)
          const abortController = new AbortController()
          const admitted = Promise.withResolvers<boolean>()
          const onAbort = (): void => abortController.abort(control.signal.reason)
          control.signal.addEventListener('abort', onAbort, { once: true })
          let query: Query | undefined
          let phase: 'startup' | 'account check' | 'generation' = 'startup'
          let nativeExit: number | null | undefined
          try {
            query = sdk.query({
              prompt: admittedPrompt(input.prompt, admitted.promise, abortController.signal),
              options: {
                ...buildClaudeOptions(input, cwd, abortController, env),
                ...(pathToClaudeCodeExecutable === undefined ? {} : { pathToClaudeCodeExecutable }),
                spawnClaudeCodeProcess: child => {
                  const process = owned.spawn(child.command, child.args, { cwd: child.cwd, env: child.env })
                  process.once('exit', code => { nativeExit = code })
                  if (process.pid !== undefined) onProcess?.(process.pid, 'native')
                  return process
                },
              },
            })
            phase = 'account check'
            checkSubscription(await withTimeout(query.accountInfo(), startupDeadline - Date.now(), 'Claude Code did not report account information in time', control))
            control.throwIfStopped()
            phase = 'generation'
            admitted.resolve(true)
            return await control.wait(consume(query, state))
          } catch (error) {
            control.throwIfStopped()
            throw mapThrown(error, phase, nativeExit)
          } finally {
            control.signal.removeEventListener('abort', onAbort)
            admitted.resolve(false)
            abortController.abort()
            try { query?.close() }
            finally { await owned.close() }
          }
        }, beforeCleanup, control)
      } catch (error) {
        const observations = observationsOf(state)
        throw observations === undefined ? error : observeUsageError(error, observations)
      } finally {
        control.dispose()
      }
    },

    async preflight(options: ExecutionControlOptions = {}) {
      const control = createExecutionControl(options)
      try {
        control.throwIfStopped()
        const startupDeadline = Date.now() + PREFLIGHT_TIMEOUT_MS
        const env = buildClaudeEnv(sourceEnv)
        const sdk = await withTimeout(loadSdk(), startupDeadline - Date.now(), 'Claude Code SDK did not load in time', control)
        await withTempDir('lexaflow-claude-', async cwd => {
          control.throwIfStopped()
          const owned = createOwnedProcesses(control)
          const idle = new AbortController()
          const onAbort = (): void => idle.abort(control.signal.reason)
          control.signal.addEventListener('abort', onAbort, { once: true })
          let query: Query | undefined
          let phase: 'startup' | 'account check' = 'startup'
          let nativeExit: number | null | undefined
          try {
            query = sdk.query({ prompt: idlePrompt(idle.signal), options: {
              ...lockdownOptions(cwd, env),
              abortController: idle,
              ...(pathToClaudeCodeExecutable === undefined ? {} : { pathToClaudeCodeExecutable }),
              spawnClaudeCodeProcess: child => {
                const process = owned.spawn(child.command, child.args, { cwd: child.cwd, env: child.env })
                process.once('exit', code => { nativeExit = code })
                if (process.pid !== undefined) onProcess?.(process.pid, 'native')
                return process
              },
            } })
            phase = 'account check'
            const account = await withTimeout(
              query.accountInfo(), startupDeadline - Date.now(),
              'Claude Code did not report account information in time', control,
            )
            checkSubscription(account)
          } catch (error) {
            control.throwIfStopped()
            throw mapThrown(error, phase, nativeExit)
          } finally {
            control.signal.removeEventListener('abort', onAbort)
            idle.abort()
            try { query?.close() }
            finally { await owned.close() }
          }
        }, undefined, control)
      } finally {
        control.dispose()
      }
    },
  }
}
