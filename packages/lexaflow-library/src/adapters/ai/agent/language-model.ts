import type {
  JSONSchema7,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider'
import { AgentError } from './errors.js'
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
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number }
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

function toResult(result: AgentRunResult, fallbackModelId: string): LanguageModelV4GenerateResult {
  const { inputTokens, outputTokens, cacheReadTokens = 0 } = result.usage
  return {
    content: [{ type: 'text', text: result.text }],
    finishReason: { unified: result.finishReason ?? 'interrupted', raw: result.rawFinishReason },
    usage: {
      inputTokens: {
        total: inputTokens,
        noCache: inputTokens - cacheReadTokens,
        cacheRead: cacheReadTokens,
        cacheWrite: undefined,
      },
      outputTokens: { total: outputTokens, text: outputTokens, reasoning: undefined },
    },
    warnings: [],
    response: { modelId: result.modelId ?? fallbackModelId },
    ...(result.listPriceUsd === undefined
      ? {}
      : { providerMetadata: { lexaflow: { listPriceUsd: result.listPriceUsd } } }),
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
          return toResult({ text: '', finishReason: 'error', rawFinishReason: 'invalid-output', usage: { inputTokens: 0, outputTokens: 0 } }, reportedModelId)
        }
        throw error
      }
    },
    async doStream() {
      throw new Error(`Provider "${provider}" does not support streaming`)
    },
  }
}
