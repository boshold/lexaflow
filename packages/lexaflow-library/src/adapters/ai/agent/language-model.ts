import type {
  JSONSchema7,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider'
import { AgentError } from './errors.js'
import { getUsageObservations, type UsageObservation } from '../usage.js'
import { sumNullable } from '../../../core/usage.js'
import type { ExecutionControlOptions } from '../../../core/execution-control.js'

export type AgentReasoning = NonNullable<LanguageModelV4CallOptions['reasoning']>

export interface AgentRunRequest {
  instructions: string
  prompt: string
  jsonSchema: JSONSchema7
  model?: string
  reasoning: AgentReasoning
  abortSignal?: AbortSignal
  deadlineAt?: number
  shutdownTimeoutMs?: number
}

export interface AgentRunResult {
  text: string
  finishReason: LanguageModelV4GenerateResult['finishReason']['unified']
  rawFinishReason?: string
  usage: { inputTokens: number | null; outputTokens: number | null; cacheReadTokens?: number | null }
  observations?: UsageObservation[]
  modelId?: string
  listPriceUsd?: number
}

export interface AgentRunner {
  run(request: AgentRunRequest): Promise<AgentRunResult>
  preflight(control?: ExecutionControlOptions): Promise<void>
}

function instructionsOf(prompt: LanguageModelV4Prompt): string {
  return prompt
    .flatMap(message => (message.role === 'system' ? [message.content] : []))
    .join('\n')
}

function userTextOf(prompt: LanguageModelV4Prompt): string {
  return prompt
    .flatMap(message => (message.role === 'user' ? message.content : []))
    .flatMap(part => (part.type === 'text' ? [part.text] : []))
    .join('\n')
}

function toRequest(provider: string, modelId: string | undefined, options: LanguageModelV4CallOptions): AgentRunRequest {
  const format = options.responseFormat
  if (format?.type !== 'json' || !format.schema) {
    throw new Error(`Provider "${provider}" only supports JSON output with a schema`)
  }
  const control = options.providerOptions?.lexaflow
  const deadlineAt = control?.deadlineAt
  const shutdownTimeoutMs = control?.shutdownTimeoutMs
  return {
    instructions: instructionsOf(options.prompt),
    prompt: userTextOf(options.prompt),
    jsonSchema: format.schema,
    ...(modelId === undefined ? {} : { model: modelId }),
    reasoning: options.reasoning ?? 'provider-default',
    ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    ...(typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? { deadlineAt } : {}),
    ...(typeof shutdownTimeoutMs === 'number' && Number.isInteger(shutdownTimeoutMs) && shutdownTimeoutMs > 0 ? { shutdownTimeoutMs } : {}),
  }
}

export function unknownAgentUsage(): UsageObservation {
  return { inputTokens: null, outputTokens: null, cacheReadTokens: null }
}

export function measuredAgentNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function agentUsageOf(source: UsageObservation[]): Pick<AgentRunResult, 'usage' | 'observations' | 'modelId' | 'listPriceUsd'> {
  const observations = source.length === 0 ? [unknownAgentUsage()] : source
  const usage = observations.reduce<AgentRunResult['usage']>((total, observation) => ({
    inputTokens: sumNullable(total.inputTokens, observation.inputTokens),
    outputTokens: sumNullable(total.outputTokens, observation.outputTokens),
    cacheReadTokens: sumNullable(total.cacheReadTokens ?? null, observation.cacheReadTokens ?? null),
  }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 })
  const listPriceUsd = observations.reduce<number | null>((total, observation) => sumNullable(total, observation.listPriceUsd ?? null), 0)
  const modelIds = new Set(observations.map(observation => observation.modelId))
  const modelId = modelIds.size === 1 ? observations[0]?.modelId : undefined
  return { usage, observations, ...(modelId === undefined ? {} : { modelId }), ...(listPriceUsd === null ? {} : { listPriceUsd }) }
}

function toResult(result: AgentRunResult, fallbackModelId: string): LanguageModelV4GenerateResult {
  const { inputTokens, outputTokens, cacheReadTokens } = result.usage
  const observations = result.observations?.length ? result.observations : [{
    inputTokens, outputTokens, cacheReadTokens: cacheReadTokens ?? null,
    ...(result.modelId === undefined ? {} : { modelId: result.modelId }),
    ...(result.listPriceUsd === undefined ? {} : { listPriceUsd: result.listPriceUsd }),
  }]
  const noCacheTokens = observations.reduce<number | null>((total, observation) => sumNullable(total, observation.noCacheTokens ?? null), 0)
  const cacheWriteTokens = observations.reduce<number | null>((total, observation) => sumNullable(total, observation.cacheWriteTokens ?? null), 0)
  return {
    content: [{ type: 'text', text: result.text }],
    finishReason: { unified: result.finishReason ?? 'interrupted', raw: result.rawFinishReason },
    usage: {
      inputTokens: {
        total: inputTokens ?? undefined,
        noCache: noCacheTokens ?? undefined,
        cacheRead: cacheReadTokens ?? undefined,
        cacheWrite: cacheWriteTokens ?? undefined,
      },
      outputTokens: { total: outputTokens ?? undefined, text: outputTokens ?? undefined, reasoning: undefined },
    },
    warnings: [],
    response: { modelId: result.modelId ?? fallbackModelId },
    providerMetadata: { lexaflow: {
      usageObservations: observations.map(observation => ({ ...observation })),
      ...(result.listPriceUsd === undefined ? {} : { listPriceUsd: result.listPriceUsd }),
    } },
  }
}

export function createAgentLanguageModel(
  provider: string,
  modelId: string | undefined,
  runner: AgentRunner,
): LanguageModelV4 {
  const reportedModelId = modelId ?? 'default'
  return {
    specificationVersion: 'v4',
    provider,
    modelId: reportedModelId,
    supportedUrls: {},
    async doGenerate(options) {
      const request = toRequest(provider, modelId, options)
      try {
        return toResult(await runner.run(request), reportedModelId)
      } catch (error) {
        if (error instanceof AgentError && error.kind === 'invalid-output') {
          return toResult({ text: '', finishReason: 'error', rawFinishReason: 'invalid-output', ...agentUsageOf([...(getUsageObservations(error) ?? [unknownAgentUsage()])]) }, reportedModelId)
        }
        throw error
      }
    },
    async doStream() {
      throw new Error(`Provider "${provider}" does not support streaming`)
    },
  }
}
