import { APICallError, NoObjectGeneratedError, NoOutputGeneratedError, Output, generateText } from 'ai'
import type { LanguageModel, LanguageModelUsage } from 'ai'
import type {
  AdapterStatus,
  AdapterUsage,
  TranslateBatchRequest,
  TranslateBatchResult,
  TranslationAdapter,
} from '../../types/adapter.js'
import type { AiConfig, InterpolationConfig, ReasoningLevel, TranslationConfig } from '../../types/config.js'
import { ConfigError } from '../../core/errors.js'
import { hash } from '../../lock/hasher.js'
import { mapConcurrent } from '../../utils/concurrency.js'
import { createLogger } from '../../utils/logger.js'
import { withRetry } from '../../utils/retry.js'
import { buildBatches } from './batcher.js'
import type { AiBatch, AiBatchItem } from './batcher.js'
import { buildInstructions, buildUserPayload } from './prompt.js'
import { resolveProvider } from './providers.js'
import type { ProviderMeta } from './providers.js'
import { TranslationResponseSchema } from './response.js'
import { AiConfigSchema } from './schema.js'
import { verifyItem } from './verify.js'

const logger = createLogger('ai')

interface AiAdapterModels {
  model?: LanguageModel
  reviewModel?: LanguageModel
  meta?: ProviderMeta
  interpolation?: InterpolationConfig
}

interface BatchResult {
  translations: Array<{ id: string; translatedValue: string }>
  errors: Array<{ id: string; error: string }>
}

interface RetryContext {
  previousAttempt?: string
  problem: string
}

class FatalAiError extends Error {}

const REASONING_ORDER: ReasoningLevel[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
]

function clampReasoning(configured: ReasoningLevel, minimum: ReasoningLevel): ReasoningLevel {
  if (configured === 'provider-default' || minimum === 'provider-default') return configured
  return REASONING_ORDER.indexOf(configured) < REASONING_ORDER.indexOf(minimum)
    ? minimum
    : configured
}

function retryPayload(prompt: string, context: RetryContext): string {
  const parsed: unknown = JSON.parse(prompt)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('AI prompt payload must be an object')
  }
  return JSON.stringify({
    ...parsed,
    ...(context.previousAttempt !== undefined && { previousAttempt: context.previousAttempt }),
    problem: context.problem,
  })
}

function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) return true
  if (!(error instanceof Error)) return false
  return 'code' in error && typeof error.code === 'string'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class AiAdapter implements TranslationAdapter {
  readonly name = 'ai'
  readonly capabilities = { pluralGeneration: true, usage: true }
  private readonly config: AiConfig
  private readonly translationConfig: TranslationConfig
  private readonly model: LanguageModel
  private readonly meta: ProviderMeta
  private readonly modelName: string
  private readonly instructions: string
  private readonly interpolation: InterpolationConfig
  private usage: AdapterUsage

  constructor(config: AiConfig, translationConfig: TranslationConfig, models?: AiAdapterModels) {
    const parsed = AiConfigSchema.safeParse(config)
    if (!parsed.success) throw new ConfigError(`Invalid AI config: ${parsed.error.message}`)
    this.config = parsed.data
    this.translationConfig = translationConfig
    const resolved = resolveProvider(this.config)
    this.model = models?.model ?? resolved.model
    this.meta = models?.meta ?? resolved.meta
    this.modelName = this.config.model ?? this.meta.defaultModel
    this.instructions = buildInstructions(this.config)
    this.interpolation = models?.interpolation ?? { prefix: '{{', suffix: '}}' }
    this.usage = this.emptyUsage()
  }

  async translateBatch(request: TranslateBatchRequest): Promise<TranslateBatchResult> {
    this.usage = this.emptyUsage()
    const batches = buildBatches(request.texts, {
      batchSize: this.config.batchSize,
      maxTokens: Number.MAX_SAFE_INTEGER,
    })
    const settled = await mapConcurrent(
      batches,
      this.translationConfig.concurrency,
      batch => this.runBatch(batch, request),
      { stopOnError: this.translationConfig.failureMode === 'abort' },
    )
    const translations: BatchResult['translations'] = []
    const errors: BatchResult['errors'] = []

    for (let index = 0; index < settled.length; index++) {
      const result = settled[index]!
      if (result.status === 'fulfilled') {
        translations.push(...result.value.translations)
        errors.push(...result.value.errors)
        continue
      }
      if (result.reason instanceof FatalAiError) throw result.reason
      if (this.translationConfig.failureMode === 'abort') throw result.reason
      for (const requestIds of batches[index]!.idMap.values()) {
        for (const id of requestIds) errors.push({ id, error: errorMessage(result.reason) })
      }
    }

    return {
      translations,
      ...(errors.length > 0 && { errors }),
      usage: { ...this.usage },
    }
  }

  private async runBatch(
    batch: AiBatch,
    request: TranslateBatchRequest,
    invalidJsonRetried = false,
    retryContext?: RetryContext,
  ): Promise<BatchResult> {
    try {
      const response = await this.requestBatch(batch, request, retryContext)
      return this.collect(batch, request, response.items)
    } catch (error) {
      if (NoObjectGeneratedError.isInstance(error)) {
        this.recordUsage(error.usage)
        if (!invalidJsonRetried) {
          return this.runBatch(batch, request, true, {
            ...(error.text !== undefined && { previousAttempt: error.text }),
            problem: 'previous answer was not valid JSON',
          })
        }
        return this.splitBatch(batch, request, 'response: model returned invalid structured output')
      }
      if (NoOutputGeneratedError.isInstance(error)) {
        return this.splitBatch(batch, request, 'response: model produced no output')
      }
      throw this.providerError(error)
    }
  }

  private async requestBatch(
    batch: AiBatch,
    request: TranslateBatchRequest,
    context?: RetryContext,
  ): Promise<{ items: Array<{ id: string; text: string }> }> {
    const start = Date.now()
    const basePrompt = buildUserPayload(batch, {
      sourceLocale: request.sourceLocale,
      targetLocale: request.targetLocale,
      targetPluralForms: request.targetPluralForms,
      config: this.config,
    })
    const prompt = context ? retryPayload(basePrompt, context) : basePrompt
    logger.debug(`Request ${request.sourceLocale} → ${request.targetLocale}: ${batch.items.length} item(s)`)
    const result = await withRetry(
      () => this.send('translation', () => generateText({
        model: this.model,
        instructions: this.instructions,
        prompt,
        temperature: this.config.temperature,
        reasoning: clampReasoning(this.config.reasoning, this.meta.minReasoning(this.modelName)),
        maxRetries: 0,
        output: Output.object({ schema: TranslationResponseSchema }),
        providerOptions: this.meta.providerOptions({ instructionsHash: hash(this.instructions) }),
      })),
      {
        retries: this.translationConfig.retries,
        shouldRetry: error => this.shouldRetryProvider(error),
        waitFor: () => undefined,
      },
    )
    this.recordUsage(result.usage)
    logger.debug(`Response ${request.sourceLocale} → ${request.targetLocale}: ${batch.items.length} item(s), ${Date.now() - start}ms`)
    if (result.finishReason === 'length') throw new NoOutputGeneratedError()
    return result.output
  }

  private async retryItem(
    item: AiBatchItem,
    requestIds: string[],
    request: TranslateBatchRequest,
    initialAttempt: string | undefined,
    initialProblem: string,
  ): Promise<BatchResult> {
    let previousAttempt = initialAttempt
    let problem = initialProblem
    const batch: AiBatch = { items: [item], idMap: new Map([[item.id, requestIds]]) }

    for (let attempt = 0; attempt < this.translationConfig.retries; attempt++) {
      try {
        const response = await this.requestBatch(batch, request, { previousAttempt, problem })
        const candidate = response.items.find(output => output.id === item.id)
        if (!candidate) {
          problem = 'id missing from model output'
          continue
        }
        const verified = verifyItem({
          source: item.value,
          translation: candidate.text,
          maxLength: item.maxLength,
          interpolation: this.interpolation,
        })
        if (verified.ok) return this.fanOut(requestIds, verified.text)
        previousAttempt = candidate.text
        problem = verified.failures.map(failure => failure.reason).join('; ')
      } catch (error) {
        if (NoObjectGeneratedError.isInstance(error) || NoOutputGeneratedError.isInstance(error)) {
          if (NoObjectGeneratedError.isInstance(error)) {
            this.recordUsage(error.usage)
            previousAttempt = error.text
          }
          problem = 'model returned invalid structured output'
          continue
        }
        throw this.providerError(error)
      }
    }

    const prefix = problem === 'id missing from model output' ? 'response' : 'verify'
    return this.fail(requestIds, `${prefix}: ${problem} after ${this.translationConfig.retries} attempts`)
  }

  private async splitBatch(
    batch: AiBatch,
    request: TranslateBatchRequest,
    singletonError: string,
  ): Promise<BatchResult> {
    if (batch.items.length === 1) {
      return this.fail(batch.idMap.get(batch.items[0]!.id) ?? [], singletonError)
    }
    const middle = Math.ceil(batch.items.length / 2)
    const halves = [batch.items.slice(0, middle), batch.items.slice(middle)]
      .map(items => ({
        items,
        idMap: new Map(items.map(item => [item.id, batch.idMap.get(item.id) ?? []])),
        ...(batch.context !== undefined && { context: batch.context }),
      }))
    const results: BatchResult[] = []
    if (this.translationConfig.failureMode === 'abort') {
      for (const half of halves) results.push(await this.runBatch(half, request))
    } else {
      results.push(...await Promise.all(halves.map(half => this.runBatch(half, request))))
    }
    return {
      translations: results.flatMap(result => result.translations),
      errors: results.flatMap(result => result.errors),
    }
  }

  private async collect(
    batch: AiBatch,
    request: TranslateBatchRequest,
    output: Array<{ id: string; text: string }>,
  ): Promise<BatchResult> {
    const known = new Set(batch.items.map(item => item.id))
    if (output.some(item => !known.has(item.id))) {
      logger.warn('Ignored model output with an unknown id')
    }
    const byId = new Map(output.filter(item => known.has(item.id)).map(item => [item.id, item.text]))
    const process = (item: AiBatchItem): Promise<BatchResult> =>
      this.collectItem(item, batch.idMap.get(item.id) ?? [], request, byId.get(item.id))
    const results: BatchResult[] = []
    if (this.translationConfig.failureMode === 'abort') {
      for (const item of batch.items) results.push(await process(item))
    } else {
      results.push(...await Promise.all(batch.items.map(process)))
    }
    return {
      translations: results.flatMap(result => result.translations),
      errors: results.flatMap(result => result.errors),
    }
  }

  private async collectItem(
    item: AiBatchItem,
    requestIds: string[],
    request: TranslateBatchRequest,
    translated: string | undefined,
  ): Promise<BatchResult> {
    if (translated === undefined) {
      return this.retryItem(item, requestIds, request, undefined, 'id missing from model output')
    }
    const verified = verifyItem({
      source: item.value,
      translation: translated,
      maxLength: item.maxLength,
      interpolation: this.interpolation,
    })
    if (verified.ok) return this.fanOut(requestIds, verified.text)
    return this.retryItem(
      item,
      requestIds,
      request,
      translated,
      verified.failures.map(failure => failure.reason).join('; '),
    )
  }

  private fanOut(ids: string[], translatedValue: string): BatchResult {
    return { translations: ids.map(id => ({ id, translatedValue })), errors: [] }
  }

  private fail(ids: string[], error: string): BatchResult {
    if (this.translationConfig.failureMode === 'abort') {
      throw new Error(`${this.config.provider}: ${error}`)
    }
    return { translations: [], errors: ids.map(id => ({ id, error })) }
  }

  private async send<T>(_kind: 'translation' | 'review', request: () => Promise<T>): Promise<T> {
    return request()
  }

  private shouldRetryProvider(error: unknown): boolean {
    if (this.meta.classifyFatal(error)) return false
    if (APICallError.isInstance(error)) {
      return error.statusCode === undefined ? error.isRetryable : error.statusCode >= 500
    }
    return isNetworkError(error)
  }

  private providerError(error: unknown): Error {
    const fatal = this.meta.classifyFatal(error)
    const detail = this.meta.parseErrorBody(error).message ?? errorMessage(error)
    if (fatal === 'auth') return new FatalAiError(`${this.config.provider}: Provider rejected API key (${detail})`)
    if (fatal === 'model') return new FatalAiError(`${this.config.provider}: model "${this.modelName}" not found (${detail})`)
    return error instanceof Error ? error : new Error(`${this.config.provider}: ${detail}`)
  }

  private emptyUsage(): AdapterUsage {
    return {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costUsd: null,
      paidEquivalentUsd: null,
      model: `${this.config.provider}/${this.modelName}`,
    }
  }

  private recordUsage(usage: LanguageModelUsage | undefined): void {
    this.usage.requests++
    this.usage.inputTokens += usage?.inputTokens ?? 0
    this.usage.outputTokens += usage?.outputTokens ?? 0
    this.usage.cacheReadTokens = (this.usage.cacheReadTokens ?? 0)
      + (usage?.inputTokenDetails.cacheReadTokens ?? 0)
  }

  async checkStatus(): Promise<AdapterStatus> {
    const statusRequest = this.meta.statusRequest(this.config.apiKey, this.modelName)
    try {
      const response = await fetch(statusRequest.url, { method: 'GET', headers: statusRequest.headers })
      if (response.ok) return { available: true }
      return { available: false, error: `HTTP ${response.status}` }
    } catch (error) {
      return { available: false, error: errorMessage(error) }
    }
  }

  validateConfig(config: unknown): void {
    const parsed = AiConfigSchema.safeParse(config)
    if (!parsed.success) throw new ConfigError(`Invalid AI config: ${parsed.error.message}`)
  }
}
