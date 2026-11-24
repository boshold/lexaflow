import { createExecutionControl, ExecutionCleanupError, executionShutdownDeadline, isExecutionStopped, resumeExecutionAfterCleanup, waitForExecution, type ExecutionControl, type ExecutionControlOptions } from '../../../core/execution-control.js'
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import type {
  CodexOptions,
  ModelReasoningEffort,
  ThreadEvent,
  ThreadItem,
  ThreadOptions,
} from '@openai/codex-sdk'
import { AgentError, type AgentErrorKind } from './errors.js'
import { BudgetExhaustedError, QuotaExhaustedError } from '../errors.js'
import { agentUsageOf, measuredAgentNumber, unknownAgentUsage, type AgentReasoning, type AgentRunner, type AgentRunRequest, type AgentRunResult } from './language-model.js'
import { observeUsageError, type UsageObservation } from '../usage.js'
import { baseAgentEnv, messageOf, sdkLoader, sdkMissingError, withTempDir, type WorkingDirectoryHook } from './shared.js'
import { createCodexEnvironment, createCodexProcess } from './codex-process.js'
import { createOwnedProcesses } from './owned-process.js'

type CodexSdk = typeof import('@openai/codex-sdk')
type SdkImporter = () => Promise<CodexSdk>

const SDK_PACKAGE = '@openai/codex-sdk'
const PREFLIGHT_TIMEOUT_MS = 30_000
const TOOL_ITEM_TYPES: ReadonlySet<ThreadItem['type']> = new Set([
  'command_execution',
  'file_change',
  'mcp_tool_call',
  'web_search',
])
const PASSIVE_ITEM_TYPES: ReadonlySet<string> = new Set(['agent_message', 'reasoning', 'error', 'todo_list'])

// Tied to Codex 0.171: compare with `codex features list` on every SDK bump.
export const CODEX_DISABLED_FEATURES: readonly string[] = Object.freeze([
  'shell_tool',
  'unified_exec',
  'unified_exec_tty',
  'multi_agent',
  'multi_agent_v2',
  'apps',
  'tool_suggest',
  'image_generation',
  'fast_mode',
  'ultrafast_mode',
  'realtime_conversation',
  'goals',
  'cli_daybreak',
  'guardian_approval',
  'guardian_reuse_parent_compaction',
  'computer_use',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'browser_annotation_api',
  'in_app_browser',
  'code_mode_host',
  'code_mode_interrupt',
  'code_mode_only_strict_3p_tools',
  'code_mode_host_grpc',
  'code_mode_host_output_truncation',
  'hooks',
  'shell_snapshot',
  'view_image',
  'sleep_tool',
  'skill_mcp_dependency_install',
  'skill_search',
  'mentions_v2',
  'remote_plugin',
  'plugin_sharing',
  'daemon_auto_start',
  'in_app_local_automation',
  'in_app_chat',
  'in_app_dictation',
  'in_app_updates',
  'in_app_voice',
  'worktrees',
  'workspace_dependencies',
  'auth_elicitation',
  'tool_call_mcp_elicitation',
  'unbounded_connection_retries',
  'tui_workspace',
])

function importSdk(): Promise<CodexSdk> {
  return import('@openai/codex-sdk')
}

export function buildCodexEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return baseAgentEnv(source, ['CODEX_HOME'])
}

export function codexReasoningEffort(reasoning: AgentReasoning): ModelReasoningEffort | undefined {
  switch (reasoning) {
    case 'provider-default':
      return undefined
    case 'none':
    case 'minimal':
      return 'minimal'
    default:
      return reasoning
  }
}

export function buildCodexOptions(instructions: string): CodexOptions {
  return {
    env: buildCodexEnv(),
    config: {
      features: Object.fromEntries(CODEX_DISABLED_FEATURES.map(name => [name, false])),
      agents: { enabled: false },
      allow_login_shell: false,
      forced_login_method: 'chatgpt',
      notify: [],
      web_search: 'disabled',
      ...(instructions === '' ? {} : { developer_instructions: instructions }),
    },
  }
}

export function buildThreadOptions(
  request: AgentRunRequest,
  workingDirectory: string,
  effort: ModelReasoningEffort | undefined,
): ThreadOptions {
  return {
    ...(request.model === undefined ? {} : { model: request.model }),
    sandboxMode: 'read-only',
    approvalPolicy: 'never',
    networkAccessEnabled: false,
    webSearchMode: 'disabled',
    workingDirectory,
    skipGitRepoCheck: true,
    ...(effort === undefined ? {} : { modelReasoningEffort: effort }),
  }
}

const PLAN_LIMIT_TEXT = /hit your usage limit/i
const AUTH_TEXT =
  /not logged in|401 unauthorized|unexpected status 401|status code 401|please run [`'"]?codex login|refresh token (was |has )?(expired|revoked|invalid)/i
const MODEL_TEXT = /model.{0,80}(not found|does not exist|not supported)|model_not_found/i
const UNSUPPORTED_MINIMAL_TEXT = /minimal/i
const REASONING_TEXT = /reasoning|effort/i
const MISSING_NATIVE_TEXT = /(?:^|\n|: )(?:Error: )?Missing optional dependency @openai\/codex-(?:linux|darwin|win32)-(?:x64|arm64)\. Reinstall Codex: (?:bun install -g|pnpm add -g|vp install -g|npm install -g) @openai\/codex@latest(?:\s|$)/
const RETRY_AT_TEXT = /try again at ([^\n]+?)\.?\s*$/im
const CLOCK_TEXT = /^(\d{1,2}):(\d{2})\s*([ap]m)?$/i

export function parseResetAt(text: string, now: Date = new Date()): number | undefined {
  const match = RETRY_AT_TEXT.exec(text)
  if (!match?.[1]) return undefined
  const raw = match[1].trim().replace(/(\d+)(st|nd|rd|th)\b/gi, '$1')

  const clock = CLOCK_TEXT.exec(raw)
  if (clock) {
    let hours = Number(clock[1])
    const minutes = Number(clock[2])
    const meridiem = clock[3]?.toLowerCase()
    if (meridiem === 'pm' && hours < 12) hours += 12
    if (meridiem === 'am' && hours === 12) hours = 0
    if (hours > 23 || minutes > 59) return undefined
    const reset = new Date(now)
    reset.setHours(hours, minutes, 0, 0)
    if (reset.getTime() <= now.getTime()) reset.setDate(reset.getDate() + 1)
    return reset.getTime()
  }

  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) ? undefined : parsed
}

function classify(text: string): AgentErrorKind {
  if (PLAN_LIMIT_TEXT.test(text)) return 'plan-limit'
  if (AUTH_TEXT.test(text)) return 'auth'
  if (MODEL_TEXT.test(text)) return 'model'
  return 'transient'
}

export function mapCodexError(error: unknown): Error {
  if (error instanceof AgentError || error instanceof BudgetExhaustedError || error instanceof QuotaExhaustedError || isExecutionStopped(error)) return error
  const text = messageOf(error)
  if (MISSING_NATIVE_TEXT.test(text)) return missingCliError()
  const kind = classify(text)
  if (kind === 'plan-limit') {
    const resetAt = parseResetAt(text)
    return new AgentError('plan-limit', 'Codex subscription usage limit reached', resetAt === undefined ? {} : { resetAt })
  }
  if (kind === 'model') {
    return new AgentError(
      'model',
      'Codex rejected the model. Set a different one in ai.providers.codex.model.',
    )
  }
  return new AgentError(kind, kind === 'auth' ? 'Codex subscription authentication failed. Run "codex login".' : 'Codex request failed')
}

function isUnsupportedMinimal(error: unknown): boolean {
  const text = messageOf(error)
  return UNSUPPORTED_MINIMAL_TEXT.test(text) && REASONING_TEXT.test(text)
}

interface CollectedTurn {
  finalResponse: string
  observations: UsageObservation[]
  currentObservation?: UsageObservation
  completed: boolean
}

function toolUseError(): AgentError {
  return new AgentError('tool-use', 'AI_AGENT_TOOL_USE: Codex attempted unsupported tool activity')
}

// Error items (e.g. "Code Mode is unavailable") are expected with the lockdown flags and ignored.
async function collectTurn(events: AsyncGenerator<ThreadEvent>, abort: () => void, turn: CollectedTurn): Promise<CollectedTurn> {
  for await (const event of events) {
    switch (event.type) {
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        if (TOOL_ITEM_TYPES.has(event.item.type) || !PASSIVE_ITEM_TYPES.has(event.item.type)) {
          abort()
          throw toolUseError()
        }
        if (event.item.type === 'agent_message') {
          if (turn.completed) {
            if (turn.currentObservation !== undefined) turn.observations.push(turn.currentObservation)
            turn.currentObservation = unknownAgentUsage()
          }
          if (event.type === 'item.completed') turn.finalResponse = event.item.text
          turn.completed = false
        }
        break
      case 'turn.started':
        if (turn.currentObservation !== undefined) turn.observations.push(turn.currentObservation)
        turn.currentObservation = unknownAgentUsage()
        turn.finalResponse = ''
        turn.completed = false
        break
      case 'turn.completed':
        turn.currentObservation = {
          inputTokens: measuredAgentNumber(event.usage?.input_tokens),
          outputTokens: measuredAgentNumber(event.usage?.output_tokens),
          cacheReadTokens: measuredAgentNumber(event.usage?.cached_input_tokens),
        }
        turn.completed = true
        break
      case 'turn.failed':
        throw new Error(event.error.message)
      case 'error':
        throw new Error(event.message)
      default:
        break
    }
  }
  return turn
}

function turnObservations(turn: CollectedTurn): UsageObservation[] {
  return [...turn.observations, ...(turn.currentObservation === undefined ? [] : [turn.currentObservation])]
}

function toRunResult(turn: CollectedTurn): AgentRunResult {
  if (turn.finalResponse.trim() === '') {
    throw new AgentError('invalid-output', 'Codex returned an empty response')
  }
  const observations = turnObservations(turn)
  return {
    text: turn.finalResponse,
    finishReason: turn.completed ? 'stop' : 'interrupted',
    ...(turn.completed ? { rawFinishReason: 'turn.completed' } : {}),
    ...agentUsageOf(observations.length === 0 ? [unknownAgentUsage()] : observations),
  }
}

export function resolveCodexBinary(): string {
  const local = createRequire(import.meta.url)
  const candidates = local.resolve.paths(SDK_PACKAGE) ?? []
  for (const directory of candidates) {
    const manifest = join(directory, SDK_PACKAGE, 'package.json')
    if (!existsSync(manifest)) continue
    try {
      return createRequire(realpathSync(manifest)).resolve('@openai/codex/bin/codex.js')
    } catch (error) {
      throw new AgentError('cli-missing', `Codex CLI binary not found next to ${SDK_PACKAGE}`, { cause: error })
    }
  }
  throw sdkMissingError('codex', SDK_PACKAGE)
}

export interface CommandOutcome {
  exitCode: number | null
  output: string
}

function missingCliError(): AgentError {
  return new AgentError('cli-missing', 'AI_CLI_MISSING: Codex executable is unavailable. Reinstall @openai/codex-sdk with optional dependencies.')
}

async function runLoginStatus(binary: string, cwd: string, control: ExecutionControl, source: NodeJS.ProcessEnv): Promise<CommandOutcome> {
  control.throwIfStopped()
  if (!existsSync(binary)) throw missingCliError()
  const env = await createCodexEnvironment(cwd, source)
  const owner = createOwnedProcesses(control)
  try {
    const child = owner.spawn(process.execPath, [binary, 'login', 'status'], { cwd, env })
    const chunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
    return await new Promise<CommandOutcome>((resolve, reject) => {
      child.once('error', () => reject(new AgentError('cli-missing', 'Codex login status executable could not start')))
      child.once('close', exitCode => {
        try { control.throwIfStopped() }
        catch (error) { reject(error); return }
        resolve({ exitCode, output: Buffer.concat(chunks).toString('utf8') })
      })
    })
  } finally {
    await owner.close()
  }
}

export function checkLoginStatus(outcome: CommandOutcome): void {
  if (outcome.exitCode === null) throw new AgentError('transient', 'codex login status did not finish')
  if (outcome.exitCode === 0 && /chatgpt/i.test(outcome.output) && !/api key/i.test(outcome.output)) return
  if (outcome.exitCode !== 0 && MISSING_NATIVE_TEXT.test(outcome.output)) throw missingCliError()
  const reason = /api key/i.test(outcome.output)
    ? 'Codex is configured with an API key, not a ChatGPT subscription'
    : 'Codex is not logged in with ChatGPT'
  throw new AgentError('auth', `AI_NOT_LOGGED_IN: ${reason}. Run "codex login" and sign in with ChatGPT.`)
}

export interface CodexRunnerOptions {
  importSdk?: SdkImporter
  loginStatus?: () => Promise<CommandOutcome>
  resolveBinary?: () => string
  executable?: string
  env?: NodeJS.ProcessEnv
  onProcess?: (pid: number, kind: 'native' | 'bridge') => void
  // Test seam: inspect the temp working directory after a run, before it is removed.
  beforeCleanup?: WorkingDirectoryHook
}

export function createCodexRunner(options: CodexRunnerOptions = {}): AgentRunner {
  const loadSdk = sdkLoader(SDK_PACKAGE, 'codex', options.importSdk ?? importSdk)
  const environment = buildCodexEnv(options.env)
  const executable = options.executable
  const onProcess = options.onProcess
  const resolveBinary = options.resolveBinary ?? resolveCodexBinary
  const loginStatus = options.loginStatus
  const beforeCleanup = options.beforeCleanup

  async function runTurn(
    sdk: CodexSdk,
    request: AgentRunRequest,
    cwd: string,
    effort: ModelReasoningEffort | undefined,
    control: ExecutionControl,
    turn: CollectedTurn,
  ): Promise<CollectedTurn> {
    control.throwIfStopped()
    const controller = new AbortController()
    let events: AsyncGenerator<ThreadEvent> | undefined
    const onAbort = (): void => controller.abort(request.abortSignal?.reason)
    const processRoot = await mkdtemp(join(cwd, 'turn-'))
    const owned = await createCodexProcess(processRoot, control, {
      executable: executable ?? resolveCodexBinary(), nodeScript: executable === undefined,
      env: environment, ...(onProcess === undefined ? {} : { onProcess }),
    })
    request.abortSignal?.addEventListener('abort', onAbort, { once: true })
    if (request.abortSignal?.aborted) onAbort()
    try {
      const codex = new sdk.Codex({ ...buildCodexOptions(request.instructions), env: owned.env, codexPathOverride: owned.path })
      const thread = codex.startThread(buildThreadOptions(request, processRoot, effort))
      const streamed = await control.wait(thread.runStreamed(request.prompt, {
        outputSchema: request.jsonSchema, signal: controller.signal,
      }))
      events = streamed.events
      return await control.wait(collectTurn(events, () => controller.abort(), turn))
    } catch (error) {
      throw owned.error() ?? error
    } finally {
      request.abortSignal?.removeEventListener('abort', onAbort)
      if (control.signal.aborted) controller.abort(control.signal.reason)
      try {
        await owned.close()
      } finally {
        if (events !== undefined) {
          await waitForExecution(events.return(undefined), { deadlineAt: executionShutdownDeadline(control) }).catch(error => {
            if (!control.signal.aborted) throw error
          })
        }
      }
    }
  }

  /** Models that rejected the minimal effort: they get low at once */
  const minimalRejected = new Set<string | undefined>()

  return {
    async run(request) {
      const control = createExecutionControl({ ...request, signal: request.abortSignal })
      const state: CollectedTurn = { finalResponse: '', completed: false, observations: [] }
      try {
        control.throwIfStopped()
        const input = { ...request, jsonSchema: structuredClone(request.jsonSchema) }
        const sdk = await control.wait(loadSdk())
        const controlled = { ...input, abortSignal: control.signal }
        return await withTempDir('lexaflow-codex-', async cwd => {
          const requested = codexReasoningEffort(input.reasoning)
          const effort = requested === 'minimal' && minimalRejected.has(input.model) ? 'low' : requested
          try {
            let turn: CollectedTurn
            try {
              turn = await runTurn(sdk, controlled, cwd, effort, control, state)
            } catch (error) {
              if (effort !== 'minimal' || !isUnsupportedMinimal(error)) throw error
              control.throwIfStopped()
              minimalRejected.add(input.model)
              resumeExecutionAfterCleanup(control)
              if (turnObservations(state).length === 0) state.observations.push(unknownAgentUsage())
              turn = await runTurn(sdk, controlled, cwd, 'low', control, state)
            }
            return toRunResult(turn)
          } catch (error) {
            if (error instanceof ExecutionCleanupError) throw error
            control.throwIfStopped()
            throw mapCodexError(error)
          }
        }, beforeCleanup, control)
      } catch (error) {
        const observations = turnObservations(state)
        throw observations.length === 0 ? error : observeUsageError(error, observations)
      } finally {
        control.dispose()
      }
    },

    async preflight(optionsControl: ExecutionControlOptions = {}) {
      const control = createExecutionControl({
        ...optionsControl,
        deadlineAt: Math.min(optionsControl.deadlineAt ?? Number.POSITIVE_INFINITY, Date.now() + PREFLIGHT_TIMEOUT_MS),
      })
      try {
        control.throwIfStopped()
        await control.wait(loadSdk())
        const outcome = await (loginStatus
          ? control.wait(loginStatus())
          : withTempDir('lexaflow-codex-', cwd => runLoginStatus(resolveBinary(), cwd, control, environment), undefined, control))
        control.throwIfStopped()
        checkLoginStatus(outcome)
      } finally {
        control.dispose()
      }
    },
  }
}
