import type { EffortLevel, Options, Query, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { createExecutionControl, isExecutionStopped, type ExecutionControl, type ExecutionControlOptions } from '../../../core/execution-control.js'
import { BudgetExhaustedError, QuotaExhaustedError } from '../errors.js'
import { AgentError, type AgentErrorKind } from './errors.js'
import { agentUsageOf, measuredAgentNumber, unknownAgentUsage, type AgentReasoning, type AgentRunner, type AgentRunRequest, type AgentRunResult } from './language-model.js'
import { observeUsageError, type UsageObservation } from '../usage.js'
import { sumNullable } from '../../../core/usage.js'
import { baseAgentEnv, messageOf, sdkLoader, withTempDir, type WorkingDirectoryHook } from './shared.js'

type ClaudeSdk = typeof import('@anthropic-ai/claude-agent-sdk')

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk'
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput'
const PREFLIGHT_TIMEOUT_MS = 30_000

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

function lockdownOptions(cwd: string): Options {
  return {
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
    cwd,
    env: buildClaudeEnv(),
  }
}

export function buildClaudeOptions(
  request: AgentRunRequest,
  cwd: string,
  abortController: AbortController,
): Options {
  const effort = claudeEffort(request.reasoning)
  return {
    ...lockdownOptions(cwd),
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

function errorOfKind(kind: AgentErrorKind, state: RunState, text: string): AgentError {
  if (kind === 'plan-limit') return planLimitError(state, text)
  return new AgentError(kind, `Claude Code request failed: ${text}`)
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
  if (message.type === 'rate_limit_event') {
    const info = message.rate_limit_info
    if (info.resetsAt !== undefined) state.resetAt = info.resetsAt * 1000
    if (info.status === 'rejected') throw planLimitError(state, info.rateLimitType ?? 'rejected')
    return
  }
  if (message.type !== 'assistant') return
  if (message.parent_tool_use_id === null) state.assistantTruncated = message.aborted === true || message.error === 'max_output_tokens'
  for (const block of message.message.content) {
    if (block.type.endsWith('tool_use') && !('name' in block && block.name === STRUCTURED_OUTPUT_TOOL)) {
      const name = 'name' in block ? block.name : block.type
      throw new AgentError('tool-use', `AI_AGENT_TOOL_USE: Claude Code attempted to use the tool "${name}"`)
    }
    if (block.type === 'tool_use' && block.name === STRUCTURED_OUTPUT_TOOL) state.structuredToolUsed = true
  }
  const error = message.error
  if (error === undefined) return
  if (error === 'rate_limit') throw planLimitError(state, 'rate_limit')
  if (AUTH_ERRORS.has(error)) throw new AgentError('auth', `Claude Code is not usable with this login: ${error}`)
  if (error === 'model_not_found') throw new AgentError('model', 'Claude Code rejected the configured model')
  if (error === 'max_output_tokens') return
  throw new AgentError('transient', `Claude Code request failed: ${error}`)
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
    const text = `${result.subtype}: ${result.errors.join('; ')}`
    throw errorOfKind(classifyText(result.errors.join('\n')), state, text)
  }
  if (result.is_error) throw errorOfKind(classifyText(result.result), state, result.result)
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
  for await (const message of query) {
    observeMessage(message, state)
    inspectMessage(message, state)
    if (message.type === 'result') result = message
  }
  if (!result) throw new AgentError('transient', 'Claude Code ended without a result')
  return toRunResult(result, state)
}

function mapThrown(error: unknown): Error {
  if (error instanceof AgentError || error instanceof BudgetExhaustedError || error instanceof QuotaExhaustedError || isExecutionStopped(error)) return error
  const text = messageOf(error)
  return errorOfKind(classifyText(text), { assistantUsage: new Map() }, text)
}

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
  // Test seam: inspect the temp working directory after a run, before it is removed.
  beforeCleanup?: WorkingDirectoryHook
}

export function createClaudeCodeRunner(options: ClaudeCodeRunnerOptions = {}): AgentRunner {
  const loadSdk = sdkLoader(SDK_PACKAGE, 'claude-code', options.importSdk ?? importSdk)
  return {
    async run(request) {
      const control = createExecutionControl({ ...request, signal: request.abortSignal })
      const state: RunState = { assistantUsage: new Map() }
      try {
        control.throwIfStopped()
        const sdk = await control.wait(loadSdk())
        return await withTempDir('lexaflow-claude-', async cwd => {
          control.throwIfStopped()
          const abortController = new AbortController()
          const onAbort = (): void => abortController.abort(control.signal.reason)
          control.signal.addEventListener('abort', onAbort, { once: true })
          let query: Query | undefined
          try {
            query = sdk.query({ prompt: request.prompt, options: buildClaudeOptions(request, cwd, abortController) })
            return await control.wait(consume(query, state))
          } catch (error) {
            control.throwIfStopped()
            throw mapThrown(error)
          } finally {
            control.signal.removeEventListener('abort', onAbort)
            query?.close()
          }
        }, options.beforeCleanup, control)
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
        const sdk = await control.wait(loadSdk())
        await withTempDir('lexaflow-claude-', async cwd => {
          control.throwIfStopped()
          const idle = new AbortController()
          const onAbort = (): void => idle.abort(control.signal.reason)
          control.signal.addEventListener('abort', onAbort, { once: true })
          let query: Query | undefined
          try {
            query = sdk.query({ prompt: idlePrompt(idle.signal), options: { ...lockdownOptions(cwd), abortController: idle } })
            const account = await withTimeout(
              query.accountInfo(), PREFLIGHT_TIMEOUT_MS,
              'Claude Code did not report account information in time', control,
            )
            if (account.apiProvider !== 'firstParty' || !account.subscriptionType) {
              throw new AgentError(
                'auth',
                'AI_NOT_LOGGED_IN: Claude Code is not logged in with a Claude subscription. Run "claude" and log in.',
              )
            }
          } catch (error) {
            control.throwIfStopped()
            throw mapThrown(error)
          } finally {
            control.signal.removeEventListener('abort', onAbort)
            idle.abort()
            query?.close()
          }
        }, undefined, control)
      } finally {
        control.dispose()
      }
    },
  }
}
