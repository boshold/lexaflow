import { normalizeAiFileConfig } from '../../config/ai-normalize.js'
import type { AiFileConfig, AiProvider, ProviderDetection } from '../../types/config.js'
import { ENV_REFERENCE, resolveEnvVars } from '../../utils/env.js'
import { installHint } from '../../utils/package-manager.js'
import { AgentError } from './agent/errors.js'
import { getProviderDefinition } from './providers/index.js'
import { PROVIDER_INFO, isAiProvider, type ProviderInfo } from './provider-info.js'

export const DETECTION_TIMEOUT_MS = 10_000

type DetectionState = ProviderDetection['state']

export interface DetectAiProvidersOptions {
  cwd?: string
  timeoutMs?: number
  preflight?: (provider: AiProvider) => Promise<void>
}

const LOGIN_HINTS: Partial<Record<AiProvider, string>> = {
  'claude-code': 'run "claude", then /login',
  'codex': 'run "codex login"',
}

function hasConfiguredKey(provider: AiProvider, apiKey: string, env: NodeJS.ProcessEnv): boolean {
  try {
    return resolveEnvVars(apiKey, ['ai', 'providers', provider, 'apiKey'], env) !== ''
  } catch {
    return false
  }
}

function detectApiProvider(
  provider: AiProvider,
  info: ProviderInfo,
  ai: AiFileConfig,
  env: NodeJS.ProcessEnv,
): Pick<ProviderDetection, 'state' | 'hint'> {
  const configured = ai.providers?.[provider]?.apiKey
  if (configured !== undefined) {
    if (hasConfiguredKey(provider, configured, env)) return { state: 'ready' }
    const reference = ENV_REFERENCE.exec(configured)?.[1]
    return { state: 'missing-key', hint: `set ${reference ?? `ai.providers.${provider}.apiKey`}` }
  }
  const envName = info.apiKeyEnv
  if (envName !== undefined && (env[envName] ?? '') !== '') return { state: 'ready' }
  return { state: 'missing-key', hint: `set ${envName ?? `ai.providers.${provider}.apiKey`}` }
}

function stateOfError(error: unknown): DetectionState {
  if (!(error instanceof AgentError)) return 'unknown'
  switch (error.kind) {
    case 'sdk-missing':
      return 'missing-sdk'
    case 'cli-missing':
      return 'missing-cli'
    case 'auth':
      return 'not-logged-in'
    default:
      return 'unknown'
  }
}

function subscriptionHint(provider: AiProvider, info: ProviderInfo, state: DetectionState, cwd?: string): string {
  const sdkPackage = info.sdkPackage ?? provider
  const login = LOGIN_HINTS[provider] ?? `log in to ${info.label}`
  switch (state) {
    case 'missing-sdk':
      return installHint(sdkPackage, cwd)
    case 'missing-cli':
      return `reinstall ${sdkPackage}: ${installHint(sdkPackage, cwd)}`
    case 'not-logged-in':
      return login
    default:
      return `could not confirm the login; ${login}`
  }
}

async function withTimeout(promise: Promise<void>, ms: number): Promise<'done' | 'timeout'> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<'timeout'>(done => {
    timer = setTimeout(() => done('timeout'), ms)
  })
  try {
    return await Promise.race([promise.then(() => 'done' as const), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function defaultPreflight(provider: AiProvider): Promise<void> {
  await getProviderDefinition(provider).meta.preflight?.()
}

async function detectSubscriptionProvider(
  provider: AiProvider,
  info: ProviderInfo,
  options: DetectAiProvidersOptions,
): Promise<Pick<ProviderDetection, 'state' | 'hint'>> {
  const preflight = options.preflight ?? defaultPreflight
  let state: DetectionState
  try {
    const outcome = await withTimeout(preflight(provider), options.timeoutMs ?? DETECTION_TIMEOUT_MS)
    state = outcome === 'done' ? 'ready' : 'unknown'
  } catch (error) {
    state = stateOfError(error)
  }
  return state === 'ready' ? { state } : { state, hint: subscriptionHint(provider, info, state, options.cwd) }
}

export async function detectAiProviders(
  ai: AiFileConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
  options: DetectAiProvidersOptions = {},
): Promise<ProviderDetection[]> {
  const normalized = normalizeAiFileConfig(ai) ?? {}
  return Promise.all(Object.keys(PROVIDER_INFO).filter(isAiProvider).map(async provider => {
    const info = PROVIDER_INFO[provider]
    const result = info.kind === 'api'
      ? detectApiProvider(provider, info, normalized, env)
      : await detectSubscriptionProvider(provider, info, options)
    return { provider, kind: info.kind, label: info.label, ...result }
  }))
}
