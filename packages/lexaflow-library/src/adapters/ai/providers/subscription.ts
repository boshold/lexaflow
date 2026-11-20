import { RetryError } from 'ai'
import type { AiProvider, ReasoningLevel } from '../../../types/config.js'
import { AgentError } from '../agent/errors.js'
import { createAgentLanguageModel, type AgentRunner } from '../agent/language-model.js'
import { PROVIDER_INFO } from '../provider-info.js'
import type { FatalProviderError, ProviderDefinition } from './shared.js'

const UNLIMITED = Number.MAX_SAFE_INTEGER

export function agentError(error: unknown): AgentError | undefined {
  const unwrapped = RetryError.isInstance(error) ? error.lastError : error
  return unwrapped instanceof AgentError ? unwrapped : undefined
}

function classifyFatal(error: unknown): FatalProviderError | undefined {
  const kind = agentError(error)?.kind
  switch (kind) {
    case 'auth':
    case 'model':
    case 'sdk-missing':
    case 'cli-missing':
    case 'tool-use':
    case 'unsupported':
      return kind
    default:
      return undefined
  }
}

export function createSubscriptionDefinition(
  provider: AiProvider,
  runner: AgentRunner,
  minReasoning: ReasoningLevel,
): ProviderDefinition {
  const info = PROVIDER_INFO[provider]
  return {
    createModel: (_config, model) => createAgentLanguageModel(provider, model ?? info.defaultModel, runner),
    meta: {
      preflight: control => runner.preflight(control),
      shouldRetry: error => {
        const agent = agentError(error)
        return agent ? agent.kind === 'transient' : undefined
      },
      limits: () => ({ rpm: UNLIMITED, tpm: UNLIMITED }),
      minReasoning: () => minReasoning,
      providerOptions: () => ({}),
      isDailyQuotaError: error => agentError(error)?.kind === 'plan-limit',
      dailyQuota: error => {
        const agent = agentError(error)
        if (agent?.kind !== 'plan-limit') return undefined
        return {
          message: `${info.label} plan limit reached: ${agent.message}`,
          ...(agent.resetAt === undefined ? {} : { exhaustedUntil: agent.resetAt }),
        }
      },
      persistentRateLimitMessage: (retries, detail) =>
        `${provider} rate limit persisted after ${retries} retries (${detail})`,
      retryAfterMs: () => undefined,
      parseErrorBody: error => {
        const agent = agentError(error)
        return agent ? { message: agent.message } : {}
      },
      classifyFatal,
    },
  }
}
