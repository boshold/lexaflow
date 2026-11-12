import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type {
  CodexOptions,
  ModelReasoningEffort,
  ThreadEvent,
  ThreadItem,
  ThreadOptions,
  Usage,
} from '@openai/codex-sdk'
import { AgentError, type AgentErrorKind } from './errors.js'
import type { AgentReasoning, AgentRunner, AgentRunRequest, AgentRunResult } from './language-model.js'
import { baseAgentEnv, messageOf, sdkLoader, sdkMissingError, withTempDir, type WorkingDirectoryHook } from './shared.js'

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

// Tied to Codex 0.167: re-check with the lockdown contract test on every SDK bump.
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

export function mapCodexError(error: unknown): AgentError {
  if (error instanceof AgentError) return error
  const text = messageOf(error)
  const kind = classify(text)
  if (kind === 'plan-limit') {
    const resetAt = parseResetAt(text)
    return new AgentError('plan-limit', text, {
      cause: error,
      ...(resetAt === undefined ? {} : { resetAt }),
    })
  }
  if (kind === 'model') {
    return new AgentError(
      'model',
      `Codex rejected the model. Set a different one in ai.providers.codex.model: ${text}`,
      { cause: error },
    )
  }
  return new AgentError(kind, `Codex request failed: ${text}`, { cause: error })
}

function isUnsupportedMinimal(error: unknown): boolean {
  const text = messageOf(error)
  return UNSUPPORTED_MINIMAL_TEXT.test(text) && REASONING_TEXT.test(text)
}

interface CollectedTurn {
  finalResponse: string
  usage: Usage | null
}

function toolUseError(item: ThreadItem): AgentError {
  return new AgentError('tool-use', `AI_AGENT_TOOL_USE: Codex attempted tool activity "${item.type}"`)
}

// Error items (e.g. "Code Mode is unavailable") are expected with the lockdown flags and ignored.
async function collectTurn(events: AsyncGenerator<ThreadEvent>, abort: () => void): Promise<CollectedTurn> {
  let finalResponse = ''
  let usage: Usage | null = null
  for await (const event of events) {
    switch (event.type) {
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        if (TOOL_ITEM_TYPES.has(event.item.type)) {
          abort()
          throw toolUseError(event.item)
        }
        if (event.type === 'item.completed' && event.item.type === 'agent_message') finalResponse = event.item.text
        break
      case 'turn.completed':
        usage = event.usage
        break
      case 'turn.failed':
        throw new Error(event.error.message)
      default:
        break
    }
  }
  return { finalResponse, usage }
}

function toRunResult(turn: CollectedTurn, modelId: string | undefined): AgentRunResult {
  if (turn.finalResponse.trim() === '') {
    throw new AgentError('invalid-output', 'Codex returned an empty response')
  }
  const usage = turn.usage
  return {
    text: turn.finalResponse,
    usage: {
      inputTokens: usage?.input_tokens ?? 0,
      outputTokens: usage?.output_tokens ?? 0,
      cacheReadTokens: usage?.cached_input_tokens ?? 0,
    },
    ...(modelId === undefined ? {} : { modelId }),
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

function runLoginStatus(binary: string, cwd: string): Promise<CommandOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binary, 'login', 'status'], {
      cwd,
      env: buildCodexEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: PREFLIGHT_TIMEOUT_MS,
    })
    const chunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.once('error', reject)
    child.once('close', exitCode => resolve({ exitCode, output: Buffer.concat(chunks).toString('utf8') }))
  })
}

export function checkLoginStatus(outcome: CommandOutcome): void {
  if (outcome.exitCode === null) throw new AgentError('transient', 'codex login status did not finish')
  if (outcome.exitCode === 0 && /chatgpt/i.test(outcome.output) && !/api key/i.test(outcome.output)) return
  const reason = /api key/i.test(outcome.output)
    ? 'Codex is configured with an API key, not a ChatGPT subscription'
    : 'Codex is not logged in with ChatGPT'
  throw new AgentError('auth', `AI_NOT_LOGGED_IN: ${reason}. Run "codex login" and sign in with ChatGPT.`)
}

export interface CodexRunnerOptions {
  importSdk?: SdkImporter
  loginStatus?: () => Promise<CommandOutcome>
  // Test seam: inspect the temp working directory after a run, before it is removed.
  beforeCleanup?: WorkingDirectoryHook
}

export function createCodexRunner(options: CodexRunnerOptions = {}): AgentRunner {
  const loadSdk = sdkLoader(SDK_PACKAGE, 'codex', options.importSdk ?? importSdk)

  async function runTurn(
    sdk: CodexSdk,
    request: AgentRunRequest,
    cwd: string,
    effort: ModelReasoningEffort | undefined,
  ): Promise<CollectedTurn> {
    const controller = new AbortController()
    const onAbort = (): void => controller.abort(request.abortSignal?.reason)
    request.abortSignal?.addEventListener('abort', onAbort, { once: true })
    if (request.abortSignal?.aborted) onAbort()
    try {
      const codex = new sdk.Codex(buildCodexOptions(request.instructions))
      const thread = codex.startThread(buildThreadOptions(request, cwd, effort))
      const { events } = await thread.runStreamed(request.prompt, {
        outputSchema: request.jsonSchema,
        signal: controller.signal,
      })
      return await collectTurn(events, () => controller.abort())
    } finally {
      request.abortSignal?.removeEventListener('abort', onAbort)
    }
  }

  return {
    async run(request) {
      const sdk = await loadSdk()
      return withTempDir('lexaflow-codex-', async cwd => {
        const effort = codexReasoningEffort(request.reasoning)
        try {
          let turn: CollectedTurn
          try {
            turn = await runTurn(sdk, request, cwd, effort)
          } catch (error) {
            if (effort !== 'minimal' || !isUnsupportedMinimal(error)) throw error
            turn = await runTurn(sdk, request, cwd, 'low')
          }
          return toRunResult(turn, request.model)
        } catch (error) {
          if (request.abortSignal?.aborted) throw error
          throw mapCodexError(error)
        }
      }, options.beforeCleanup)
    },

    async preflight() {
      await loadSdk()
      const outcome = await (options.loginStatus
        ? options.loginStatus()
        : withTempDir('lexaflow-codex-', cwd => runLoginStatus(resolveCodexBinary(), cwd)))
      checkLoginStatus(outcome)
    },
  }
}
