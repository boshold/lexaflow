import { createHash } from 'node:crypto'
import { createAnthropic } from '@ai-sdk/anthropic'
import { APICallError, NoObjectGeneratedError, NoOutputGeneratedError, Output, RetryError, generateText, wrapLanguageModel } from 'ai'
import { z } from 'zod'
import { localeListFor, severityFor } from '../../core/locale-list.js'
import type { Instructions, LanguageModel, LanguageModelUsage, ProviderMetadata } from 'ai'
import type { AdapterBatchSupport, BatchControlRequest, BatchPrepareRequest, BatchPrepareResult, UsageRequestKind } from '../../types/adapter.js'
import type {
  AdapterCapabilities,
  AdapterEstimate,
  AdapterStatus,
  ReviewRequest,
  ReviewResult,
  TranslateBatchRequest,
  TranslateBatchResult,
  TranslationAdapter,
  UsageBilling,
} from '../../types/adapter.js'
import type { AiConfig, AiTier, InterpolationConfig, ReasoningLevel, TranslationConfig } from '../../types/config.js'
import type { QaConfig } from '../../types/qa.js'
import { flagTranslation } from '../../core/qa.js'
import { CHECKS } from '../../core/checks/registry.js'
import type { AdmissionResult } from '../../core/checks/admission.js'
import type { MessageDiagnostic } from '../../types/message-gate.js'
import { detokenize } from '../../core/tokenizer.js'
import { ConfigError, ProviderSetupError } from '../../core/errors.js'
import { createExecutionControl, drainExecutionCleanup, ExecutionCleanupError, isExecutionStopped, throwIfExecutionStopped, trackExecutionCleanup, waitForExecution, type ExecutionControlOptions } from '../../core/execution-control.js'
import { hash } from '../../lock/hasher.js'
import { createSemaphore, mapConcurrent, type Semaphore } from '../../utils/concurrency.js'
import { createLogger } from '../../utils/logger.js'
import { isNetworkError, isUnsentNetworkError, withRetry } from '../../utils/retry.js'
import { AdaptiveBatchSize, rechunk } from './adaptive-batch.js'
import { createFetchBatchClient } from './batch-client.js'
import { anthropicBaseUrl } from './providers/anthropic.js'
import type { BatchClient } from './batch-client.js'
import { BatchRunner, batchCustomId, batchItemHash } from './batch-runner.js'
import { removeBatchState } from '../../core/batch-state.js'
import type { BatchReplay, BatchSettlement, BatchUsage, CapturedRequest } from './batch-runner.js'
import { buildBatches } from './batcher.js'
import type { AiBatch, AiBatchItem } from './batcher.js'
import { estimateAiRequest, estimateAiReview, RETRY_BATCH_SIZE } from './estimate.js'
import { cacheReadsRateLimited, cachesPrefix, PROMPT_CACHE_TTL_MS, promptCacheKey, PromptCacheWarmup } from './prompt-cache.js'
import type { PromptCachePrefix } from './prompt-cache.js'
import type { AgentError } from './agent/errors.js'
import { BudgetExhaustedError, QuotaExhaustedError, RequestTimeoutError } from './errors.js'
import { formCategories, responseShape } from './prompt.js'
import type { InstructionOptions, ResponseShape } from './prompt.js'
import { acceptsTemperature, effectiveTier, PROVIDER_INFO } from './provider-info.js'
import type { ProviderInfo } from './provider-info.js'
import { resolveProvider } from './providers/index.js'
import { requireApiKey } from './providers/shared.js'
import { agentError } from './providers/subscription.js'
import type { ProviderMeta } from './providers/index.js'
import { createRateLimiter } from './rate-limit.js'
import type { RateLimitClock, TrackedRateLimiter } from './rate-limit.js'
import type { MeaningConflict } from '../../types/message-gate.js'
import { conflictingMeaning, meaningConstraint } from './meaning.js'
import { meaningReadingsSchema } from './meaning-reading.js'
import type { RequestSpec } from './plan.js'
import { reviewBatch } from './review.js'
import type { ReviewItem } from './review.js'
import { attemptText, pluralReviewSchema, pluralTranslationSchema, reconcileRows, ReviewOutputSchema, ReviewResponseSchema, reviewModelSchema, TranslationOutputSchema, TranslationResponseSchema } from './response.js'
import type { ModelText, ReviewOutput, TranslationOutput } from './response.js'
import { AiConfigSchema } from './schema.js'
import { BATCH_PRICE_FACTOR, UsageMeter, withUsageEvidence, usageObservationsOf, observeUsageError, type UsageObservation } from './usage.js'
import { trackOperationUsage, withUsage } from '../../core/usage.js'
import type { PriceLookup } from './usage.js'
import { firstRefusal, textAdmission, verifyItem } from './verify.js'
import { measuresFor, plannedTokens } from './cost-model.js'
import type { Measures, PlannedTokens } from './cost-model.js'
import { rangeFactors } from './calibration.js'
import type { CalibrationSample, CalibrationStore, CalibrationView } from './calibration.js'
import { RequestPlanner } from './plan.js'
import type { RetryContext } from './plan.js'
import type { TextChecks } from './verify.js'
import type { VerifyResult } from './verify.js'
import type { EchoOptions } from '../../core/echo.js'

const logger = createLogger('ai')

const TRANSLATION_TIMEOUT_MS = 120_000
const REVIEW_TIMEOUT_MS = 300_000
/** Agent runs include SDK startup and long reasoning turns */
const SUBSCRIPTION_TIMEOUT_MS = 900_000
/** A timed-out agent run is retried once: each run spends plan quota */
const SUBSCRIPTION_TIMEOUT_RETRIES = 1
/** Soft retries per locale run (text checks the write gate does not enforce): new detectors must not multiply spend */
const SOFT_RETRY_MIN = 5
const SOFT_RETRY_SHARE = 0.03
/** Admission checks the write gate does not enforce */
const SOFT_CHECKS: ReadonlySet<string> = new Set(CHECKS.filter(check => check.stages.admission !== undefined && check.stages.gate === undefined).map(check => check.id))

interface AiAdapterModels {
  model?: LanguageModel
  reviewModel?: LanguageModel
  meta?: ProviderMeta
  interpolation?: InterpolationConfig
  /** Output format uses vue-i18n pipe plurals. */
  pipePlurals?: boolean
  /** Pipe plurals follow the target locale's categories (`output.pipePlurals: 'cldr'`). */
  pipePluralCategories?: boolean
  /** vue-i18n literals and linked messages are sent as tokens; reject invented literals. */
  protectVueI18nSyntax?: boolean
  /** Severities and thresholds for `review: 'flagged'` (`qa` in the config) */
  qa?: QaConfig
  clock?: RateLimitClock
  priceLookup?: PriceLookup
  /** Message Batches client (Anthropic); tests pass a fake */
  batchClient?: BatchClient
  /** Model whose HTTP calls go to `fetch`: captures batch request bodies and replays batch results */
  batchModel?: (fetch: typeof globalThis.fetch) => LanguageModel
  /** Retry backoff jitter source in [0, 1) */
  random?: () => number
}

/** Thrown by the capturing fetch once the request body is recorded */
class CapturedRequestSignal extends Error {}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

interface CallState {
  beforeProviderDispatch?: () => Promise<void>
  reviewedIds: Set<string>
  unresolved: Map<string, MeaningConflict>
  usage: UsageMeter
  /** Bounds the requests in flight of this call, retries included, to `translation.concurrency` */
  slots: Semaphore
  reservedBudgetUsd: number
  translationPricingModelId: string
  reviewPricingModelId: string
  fatalError?: Error
  /** Single-item retries of this call, sent together after the batches */
  retries: DeferredRetry[]
  /** Planned requests per cached prefix key: a prefix of one request gets no cache marker */
  prefixUses: Map<string, number>
  /** Planned against measured tokens of this call's requests, per model, locale and kind */
  samples: Map<string, CalibrationSample>
  /** One-form items answered with equal pipe forms and accepted as one form */
  collapsedForms: number
  /** Answers sent back for a soft admission finding only */
  softRetries: number
  /** Answers accepted with soft findings after the soft retry budget was used up */
  softAccepted: number
  /** Count messages whose forms of unlisted categories were dropped */
  droppedForms: number
  /** Answers accepted after their mis-decoded characters were repaired */
  repairedEncoding: number
  /** Set by a budget or quota stop of a batch-mode call: paid batch results are still applied, nothing else is sent */
  replayOnly?: QuotaExhaustedError | BudgetExhaustedError
}

/** What a request is for, and its planned tokens before any calibration */
interface RequestTag {
  kind: UsageRequestKind
  locale: string
  items: number
  planned: PlannedTokens
}

interface EchoedItem {
  item: AiBatchItem
  attempt: ModelText
  problem: string
}

interface DeferredRetry {
  item: AiBatchItem
  requestIds: string[]
  attempt?: ModelText
  problem: string
  /** First failure code, or `response` for a missing or refused row */
  failure: string
}

/** Share of a collected retry request that must fail again for the same reason to stop retrying those items alone */
const PERSISTENT_FAILURE_SHARE = 2 / 3
const PERSISTENT_FAILURE_MIN_ITEMS = 3

/** An agent used a tool: the run is aborted and the locale's values are dropped */
const TOOL_USE = 'AI_AGENT_TOOL_USE'

/** Errors that end a call but keep its results: quota, budget, a fatal review error */
type StopError = QuotaExhaustedError | BudgetExhaustedError | FatalAiError | ConfigError

interface BatchResult {
  translations: Array<{ id: string; translatedValue: string }>
  errors: Array<{ id: string; error: string }>
  aborted?: StopError
  /** Values written although they echo the source: a single-item request with the echo hint returned the source again */
  acceptedEchoIds?: string[]
}

/** A split half whose answer was invalid twice; its parent decides whether to split it further */
type SplitAttempt = BatchResult & { invalid?: string }

/** Items of a top-level batch whose first answer was not accepted */
interface BatchStats {
  troubled: number
}

class FatalAiError extends Error {}
class BillingAiError extends FatalAiError {}

type AdmissionStop = QuotaExhaustedError | BudgetExhaustedError | BillingAiError

/** Request fields a review request needs */
type ReviewScope = Pick<TranslateBatchRequest, 'sourceLocale' | 'targetLocale' | 'targetPluralForms' | 'budget' | 'signal' | 'deadlineAt' | 'shutdownTimeoutMs' | 'admit'>

interface ReviewRun {
  /** Corrections by request id */
  corrected: Map<string, string>
  aborted?: AdmissionStop
  dropped: number
  /** Request items in failed review requests */
  failed: number
  /** Request items not sent because the run stopped */
  notSent: number
  /** Request ids the reviewer left unchanged */
  confirmed: string[]
}

function problemOf(failures: Array<{ reason: string }>): string {
  return failures.map(failure => failure.reason).join('; ')
}

function requireUniqueRequestIds(texts: readonly { id: string }[]): void {
  if (new Set(texts.map(text => text.id)).size !== texts.length) throw new ConfigError('Adapter request has duplicate IDs')
}

function requireCompleteOutput(result: Pick<Awaited<ReturnType<typeof generateText>>, 'finishReason' | 'rawFinishReason' | 'text' | 'response' | 'usage'>): void {
  if (result.rawFinishReason === 'invalid-output') throw new NoObjectGeneratedError({
    message: 'Model returned invalid structured output', text: result.text,
    response: result.response, usage: result.usage, finishReason: result.finishReason,
  })
  if (result.finishReason !== 'stop') throw new NoOutputGeneratedError()
}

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

/** A batch result's raw usage as a usage source: priced at batch prices through `service_tier` */
function batchUsageSource(usage: Record<string, unknown>): unknown {
  const tokens = z.object({ input_tokens: z.number().catch(0), output_tokens: z.number().catch(0),
    cache_read_input_tokens: z.number().nullable().optional(), cache_creation_input_tokens: z.number().nullable().optional() }).parse(usage)
  const read = tokens.cache_read_input_tokens ?? 0
  const write = tokens.cache_creation_input_tokens ?? 0
  return { usage: { inputTokens: tokens.input_tokens + read + write, outputTokens: tokens.output_tokens, raw: { ...usage, service_tier: 'batch' },
    inputTokenDetails: { cacheReadTokens: read, noCacheTokens: tokens.input_tokens, cacheWriteTokens: write } } }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const PREFLIGHT_CODES = {
  'sdk-missing': 'AI_SDK_MISSING',
  'cli-missing': 'AI_CLI_MISSING',
  'auth': 'AI_NOT_LOGGED_IN',
} as const

function setupError(error: AgentError): ProviderSetupError | undefined {
  if (error.kind !== 'sdk-missing' && error.kind !== 'cli-missing' && error.kind !== 'auth') return undefined
  const code = PREFLIGHT_CODES[error.kind]
  return new ProviderSetupError(code)
}

function listPriceOf(metadata: ProviderMetadata | undefined): number | undefined {
  const value = metadata?.lexaflow?.listPriceUsd
  return typeof value === 'number' ? value : undefined
}

function formatWait(waitMs: number): string {
  return waitMs < 1_000 ? `${waitMs}ms` : `${(waitMs / 1_000).toFixed(1)}s`
}

export class AiAdapter implements TranslationAdapter {
  static readonly capabilities: AdapterCapabilities = { pluralGeneration: true, usage: true, review: true }
  readonly name = 'ai'
  readonly capabilities = AiAdapter.capabilities
  private readonly config: AiConfig
  private readonly tier: AiTier
  private readonly billing: UsageBilling
  private readonly info: ProviderInfo
  private preflightReady = false
  private readonly requestSlots?: Semaphore
  private budgetNoticeLogged = false
  private readonly translationConfig: TranslationConfig
  private readonly model: LanguageModel
  private readonly reviewModel: LanguageModel
  private readonly meta: ProviderMeta
  private readonly modelName: string
  private readonly instructionOptions: InstructionOptions
  private readonly planner: RequestPlanner
  /** Last send per prefix key, across calls: the next locale with the same instructions can read what this one wrote */
  private readonly sentPrefixes = new Map<string, number>()
  private calibration: CalibrationStore | undefined
  private calibrationView: Promise<CalibrationView> | undefined
  /** Provider-scale token counters of the planner's cost model */
  private readonly measures: Measures
  private readonly interpolation: InterpolationConfig
  private readonly protectVueI18nSyntax: boolean
  private readonly qa: QaConfig
  private readonly clock: RateLimitClock
  private readonly translationLimiter: TrackedRateLimiter
  private readonly reviewLimiter: TrackedRateLimiter
  private readonly priceLookup?: PriceLookup
  private quotaPause?: { until: number; message: string }
  private readonly calls = new WeakMap<AbortSignal, CallState>()
  /** Per call (keyed by its request): the first request of a prefix in a locale run goes alone */
  private readonly promptCaches = new WeakMap<object, PromptCacheWarmup>()
  readonly batch?: AdapterBatchSupport
  private readonly batchClientOverride?: BatchClient
  private readonly batchModelFactory?: (fetch: typeof globalThis.fetch) => LanguageModel
  private readonly random?: () => number
  /** Results of the prepared Message Batch by request key; each answers one request */
  private batchReplays = new Map<string, BatchReplay>()
  private batchSettlement: BatchSettlement[] = []
  /** custom_ids of batch results this run answered requests with */
  private appliedReplays = new Set<string>()
  /** Item hashes of each recorded request by locale, in record order: first-pass batches are rebuilt from them */
  private batchCompositions = new Map<string, string[][]>()

  constructor(config: AiConfig, translationConfig: TranslationConfig, models?: AiAdapterModels) {
    const parsed = AiConfigSchema.safeParse(config)
    if (!parsed.success) throw new ConfigError(`Invalid AI config: ${parsed.error.message}`)
    this.config = parsed.data
    this.tier = effectiveTier(this.config)
    this.info = PROVIDER_INFO[this.config.provider]
    if (this.info.maxConcurrency !== undefined) this.requestSlots = createSemaphore(this.info.maxConcurrency)
    this.billing = this.info.kind === 'subscription' ? 'subscription' : this.tier

    this.translationConfig = translationConfig
    const resolved = resolveProvider(this.config)
    this.model = withUsageEvidence(models?.model ?? resolved.model)
    this.reviewModel = withUsageEvidence(models?.reviewModel ?? resolved.reviewModel)
    this.meta = models?.meta ?? resolved.meta
    this.modelName = this.config.model ?? PROVIDER_INFO[this.config.provider].defaultModel
    if (this.info.kind === 'subscription') {
      logger.debug(`temperature is not supported by ${this.config.provider}; not sent`)
    }
    else if (!acceptsTemperature(this.modelName)) {
      logger.debug(`temperature is not supported by ${this.modelName}; not sent`)
    }
    this.instructionOptions = {
      pipePlurals: models?.pipePlurals,
      pipePluralCategories: models?.pipePluralCategories,
    }
    this.measures = measuresFor(this.config)
    this.planner = new RequestPlanner(this.config, this.instructionOptions, { translation: this.modelName, review: this.config.reviewModel ?? this.modelName })
    this.protectVueI18nSyntax = models?.protectVueI18nSyntax ?? false
    this.qa = models?.qa ?? {}
    this.interpolation = models?.interpolation ?? { prefix: '{{', suffix: '}}' }
    this.clock = models?.clock ?? {
      now: () => Date.now(),
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    }
    this.priceLookup = models?.priceLookup
    this.batchClientOverride = models?.batchClient
    this.batchModelFactory = models?.batchModel
    this.random = models?.random
    if (this.config.provider === 'anthropic') {
      this.batch = {
        prepare: request => this.prepareBatch(request),
        cancel: request => this.cancelBatch(request),
        finish: (stateFile, settledLocales) => this.finishBatch(stateFile, settledLocales),
      }
    }
    const translationLimits = this.resolveLimits(this.modelName)
    const reviewModelName = this.config.reviewModel ?? this.modelName
    const reviewLimits = this.resolveLimits(reviewModelName)
    const logLimiterWait = (waitMs: number): void => {
      logger.debug(`Rate limiter waiting ${formatWait(waitMs)}`)
    }
    this.translationLimiter = createRateLimiter(translationLimits, this.clock, logLimiterWait)
    this.reviewLimiter = reviewModelName === this.modelName
      && JSON.stringify(reviewLimits) === JSON.stringify(translationLimits)
      ? this.translationLimiter
      : createRateLimiter(reviewLimits, this.clock, logLimiterWait)
  }

  private state(control: ExecutionControlOptions): CallState {
    const state = control.signal === undefined ? undefined : this.calls.get(control.signal)
    if (!state) throw new Error('Missing adapter operation state')
    return state
  }

  private startCall(control: ExecutionControlOptions & Pick<TranslateBatchRequest, 'beforeProviderDispatch'>): string | undefined {
    if (control.signal === undefined) throw new Error('Missing adapter operation signal')
    this.calls.set(control.signal, {
      beforeProviderDispatch: control.beforeProviderDispatch,
      reviewedIds: new Set(),
      unresolved: new Map(),
      usage: new UsageMeter(this.usageProvider(), this.modelName, this.billing, this.priceLookup),
      slots: createSemaphore(this.concurrency()),
      reservedBudgetUsd: 0,
      translationPricingModelId: this.modelName,
      reviewPricingModelId: this.config.reviewModel ?? this.modelName,
      retries: [],
      prefixUses: new Map(),
      samples: new Map(),
      collapsedForms: 0,
      softRetries: 0,
      softAccepted: 0,
      droppedForms: 0,
      repairedEncoding: 0,
    })
    if (this.quotaPause !== undefined && this.clock.now() < this.quotaPause.until) return this.quotaPause.message
    this.quotaPause = undefined
    return undefined
  }

  canResolveMeaningConflict(operation: 'translate' | 'review'): boolean {
    return this.config.reviewMeaning === true && (operation === 'review' || this.config.review === true)
  }

  translateBatch(request: TranslateBatchRequest): Promise<TranslateBatchResult> {
    return this.controlled(request, signal => this.translateControlled({ ...request, signal }))
  }

  private controlled<T>(request: ExecutionControlOptions, execute: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const control = createExecutionControl(request)
    let finalUsage: ReturnType<UsageMeter['snapshot']> | undefined
    const operation = (async () => {
      try {
        control.throwIfStopped()
        try { return await execute(control.signal) }
        finally { await drainExecutionCleanup(control) }
      } catch (error) {
        let failure = error
        if (!(error instanceof ExecutionCleanupError)) {
          try { control.throwIfStopped() } catch (stopped) { failure = stopped }
        }
        const state = this.calls.get(control.signal)
        throw state === undefined || state.usage.snapshot().requests === 0 ? failure : withUsage(failure, state.usage.snapshot())
      } finally {
        finalUsage = this.calls.get(control.signal)?.usage.snapshot()
        await this.recordCalibration(this.calls.get(control.signal))
        this.calls.delete(control.signal)
        control.dispose()
      }
    })()
    return trackOperationUsage(operation, () => this.calls.get(control.signal)?.usage.snapshot() ?? finalUsage)
  }

  private async translateControlled(request: TranslateBatchRequest): Promise<TranslateBatchResult> {
    requireUniqueRequestIds(request.texts)
    const paused = this.startCall(request)
    if (paused !== undefined) {
      return {
        translations: [],
        usage: this.state(request).usage.snapshot(),
        aborted: { reason: 'quota', message: paused },
      }
    }
    await this.runPreflight(request)
    this.state(request).fatalError = undefined
    const batches = await this.firstPassBatches(request)
    this.planPrefixes(request, batches, request.targetLocale, request)
    // Batch results answer the batches as built; smaller batches would no longer match them
    const adaptive = this.config.adaptiveBatch && !request.batch ? new AdaptiveBatchSize(this.config.batchSize) : undefined
    const builtWith = new WeakMap<AiBatch, number>(batches.map(batch => [batch, this.config.batchSize]))
    let started = 0
    let abortError: StopError | undefined
    // mapConcurrent reads `batches` live, so batches not yet started can be replaced by smaller ones
    const settled = await mapConcurrent(
      batches,
      this.concurrency(),
      async (batch, index) => {
        started = Math.max(started, index + 1)
        if (this.state(request).fatalError) throw this.state(request).fatalError
        // A batch-mode call keeps applying its paid batch results after a stop; `replayOnly` blocks every other request
        if (abortError && !request.batch) throw abortError
        try {
          const stats: BatchStats = { troubled: 0 }
          const result = await this.runBatch(batch, request, false, undefined, index + 1, () => batches.length, stats)
          if (result.aborted) {
            abortError = result.aborted
            if (request.batch && isQuotaOrBudget(result.aborted)) this.state(request).replayOnly ??= result.aborted
          }
          const lowered = adaptive?.record(batch.items.length, stats.troubled, builtWith.get(batch) ?? this.config.batchSize)
          if (lowered !== undefined) {
            const smaller = rechunk(batches.slice(started), lowered)
            for (const next of smaller) builtWith.set(next, lowered)
            batches.splice(started, batches.length - started, ...smaller)
            logger.info(`${request.targetLocale}: batch size lowered to ${lowered} after failing batches`)
          }
          return result
        } catch (error) {
          // Not sent after a stop: the caller keeps these items pending
          if (error === abortError) throw error
          if (isAdmissionStop(error)) {
            abortError = error
            if (request.batch && isQuotaOrBudget(error)) {
              this.state(request).replayOnly ??= error
              return { translations: [], errors: [], aborted: error }
            }
          }
          if (error instanceof FatalAiError || error instanceof ConfigError) this.state(request).fatalError ??= error
          throw error
        }
      },
      { ...request, stopOnError: this.translationConfig.failureMode === 'abort' },
    )
    const translations: BatchResult['translations'] = []
    const errors: BatchResult['errors'] = []
    const acceptedEchoIds: string[] = []

    for (let index = 0; index < settled.length; index++) {
      const result = settled[index]!
      if (result.status === 'fulfilled') {
        translations.push(...result.value.translations)
        errors.push(...result.value.errors)
        acceptedEchoIds.push(...result.value.acceptedEchoIds ?? [])
        if (result.value.aborted) abortError = result.value.aborted
        continue
      }
      if (isExecutionStopped(result.reason)) throw result.reason
      if (result.reason === abortError || isAdmissionStop(result.reason)) continue
      if (result.reason instanceof FatalAiError || result.reason instanceof ConfigError) {
        throw this.state(request).fatalError ?? result.reason
      }
      if (this.translationConfig.failureMode === 'abort') throw result.reason
      for (const requestIds of batches[index]!.idMap.values()) {
        for (const id of requestIds) errors.push({ id, error: errorMessage(result.reason) })
      }
    }

    // Collected retries not sent after a budget or quota stop have no result: the caller keeps them pending
    if (abortError) this.state(request).retries.length = 0
    else {
      try {
        const retried = await this.retryCollected(request)
        translations.push(...retried.translations)
        errors.push(...retried.errors)
        acceptedEchoIds.push(...retried.acceptedEchoIds ?? [])
        abortError = retried.aborted
      } catch (error) {
        if (isAdmissionStop(error)) abortError = error
        else throw this.state(request).fatalError ?? error
      }
    }

    let reviewFlagged: TranslateBatchResult['reviewFlagged']
    let reviewAccepted: TranslateBatchResult['reviewAccepted']
    let notReviewed = 0
    if (this.config.review === 'flagged' && !request.skipReview && !abortError) {
      const reviewed = await this.reviewFlagged(request, translations)
      translations.splice(0, translations.length, ...reviewed.translations)
      abortError = reviewed.aborted
      if (reviewed.aborted) notReviewed = reviewed.notReviewed
      reviewFlagged = reviewed.flagged
      reviewAccepted = reviewed.accepted
      for (const text of reviewed.accepted) this.state(request).reviewedIds.add(text.id)
    }

    const unresolved = this.state(request).unresolved
    if (this.config.reviewMeaning && this.config.review && !request.skipReview) {
      const sources = new Map(request.texts.map(text => [text.id, text.value]))
      for (const translation of translations) {
        const source = sources.get(translation.id)
        const conflict = source === undefined ? undefined : conflictingMeaning(source, translation.translatedValue, request.sourceLocale, request.targetLocale)
        if (conflict) unresolved.set(translation.id, conflict)
        else if (abortError && source !== undefined && !this.state(request).reviewedIds.has(translation.id)) {
          const needed = meaningConstraint(source, translation.translatedValue)
          if (needed) unresolved.set(translation.id, needed)
        }
      }
    }
    return {
      translations: unresolved.size ? translations.filter(text => !unresolved.has(text.id)) : translations,
      ...(unresolved.size && { unresolvedMeaning: Array.from(unresolved, ([id, reason]) => ({ id, reason })) }),
      ...(errors.length > 0 && { errors }),
      ...(acceptedEchoIds.length > 0 && { acceptedEchoes: acceptedEchoIds.length, acceptedEchoIds }),
      ...(this.state(request).collapsedForms > 0 && { collapsedForms: this.state(request).collapsedForms }),
      ...(this.state(request).droppedForms > 0 && { droppedForms: this.state(request).droppedForms }),
      ...(this.state(request).repairedEncoding > 0 && { repairedEncoding: this.state(request).repairedEncoding }),
      ...(this.state(request).softAccepted > 0 && { diagnostics: [softBudgetDiagnostic(request.targetLocale, this.state(request).softAccepted)] }),
      ...(reviewFlagged && { reviewFlagged }),
      ...(reviewAccepted && reviewAccepted.length > 0 && { reviewAccepted }),
      usage: this.state(request).usage.snapshot(),
      ...(adaptive && adaptive.changes.length > 0 && { batchSizeChanges: adaptive.changes }),
      ...(abortError && {
        aborted: {
          reason: abortReason(abortError),
          message: abortError.message,
          ...(notReviewed > 0 && { notReviewed }),
        },
      }),
    }
  }

  private async runPreflight(control: ExecutionControlOptions): Promise<void> {
    throwIfExecutionStopped(control)
    if (this.preflightReady) return
    try {
      const preflight = this.meta.preflight?.(control) ?? Promise.resolve()
      await waitForExecution(this.info.kind === 'subscription' ? trackExecutionCleanup(preflight, control) : preflight, control)
      throwIfExecutionStopped(control)
      this.preflightReady = true
    } catch (error) {
      const agent = agentError(error)
      throw (agent && setupError(agent)) ?? error
    }
  }

  /**
   * Reviews existing translations with the flagged review prompt, whatever `review` is set to, and
   * returns only corrections that pass verification. Items with the same source, context and existing
   * translation share one review item.
   */
  review(request: ReviewRequest): Promise<ReviewResult> {
    return this.controlled(request, signal => this.reviewControlled({ ...request, signal }))
  }

  private async reviewControlled(request: ReviewRequest): Promise<ReviewResult> {
    requireUniqueRequestIds(request.texts)
    const paused = this.startCall(request)
    if (paused !== undefined) {
      return { corrections: [], confirmedIds: [], failed: 0, dropped: 0, notSent: request.texts.length, usage: this.state(request).usage.snapshot(), aborted: { reason: 'quota', message: paused } }
    }
    await this.runPreflight(request)
    this.state(request).fatalError = undefined
    const translationById = new Map(request.texts.map(text => [text.id, text.translation]))
    const flagsById = new Map(request.texts.map(text => [text.id, text.flags]))
    const texts = request.texts.map(({ translation: _translation, flags: _flags, ...text }) => text)
    const run = await this.runReviewBatches(request, texts, translationById, flagsById, {
      groupKey: text => translationById.get(text.id) ?? '',
    })
    return {
      ...(this.state(request).unresolved.size && { unresolvedMeaning: Array.from(this.state(request).unresolved, ([id, reason]) => ({ id, reason })) }),
      corrections: [...run.corrected].map(([id, translatedValue]) => ({ id, translatedValue })),
      confirmedIds: run.confirmed,
      failed: run.failed,
      dropped: run.dropped,
      notSent: run.notSent,
      usage: this.state(request).usage.snapshot(),
      ...(run.aborted && {
        aborted: {
          reason: abortReason(run.aborted),
          message: run.aborted.message,
        },
      }),
    }
  }

  async estimateReview(request: ReviewRequest): Promise<AdapterEstimate> {
    const calibration = await this.calibrated()
    return estimateAiReview(request, {
      config: this.config,
      instructionOptions: this.instructionOptions,
      model: this.config.reviewModel ?? this.modelName,
      priceLookup: this.priceLookup,
      ...(calibration && { calibration }),
    })
  }

  async estimate(request: TranslateBatchRequest): Promise<AdapterEstimate> {
    const calibration = await this.calibrated()
    return estimateAiRequest(request, {
      config: this.config,
      instructionOptions: this.instructionOptions,
      model: this.modelName,
      reviewModel: this.config.reviewModel,
      priceLookup: this.priceLookup,
      ...(calibration && { calibration }),
    })
  }

  /** Corrects estimates and `maxCost` admission from `store` and records each call's requests to it; off with `ai.calibration: false` */
  useCalibration(store: CalibrationStore): void {
    if (this.config.calibration === false) return
    this.calibration = store
    this.calibrationView = undefined
  }

  private calibrated(): Promise<CalibrationView | undefined> {
    if (this.calibration === undefined) return Promise.resolve(undefined)
    return this.calibrationView ??= this.calibration.load()
  }

  private async recordCalibration(state: CallState | undefined): Promise<void> {
    if (this.calibration === undefined || state === undefined || state.samples.size === 0) return
    await this.calibration.record([...state.samples.values()])
    this.calibrationView = undefined
  }

  /** Planned tokens for `maxCost` admission: corrected by earlier runs and raised to the high end of the range */
  private async admissionTokens(planned: PlannedTokens, kind: UsageRequestKind, model: string, locale: string): Promise<{ input: number; output: number }> {
    const correction = (await this.calibrated())?.correction({ provider: this.config.provider, model, locale, kind })
    const { high } = rangeFactors(correction)
    return { input: Math.ceil(planned.inputTokens * (correction?.input ?? 1) * high), output: Math.ceil(planned.outputTokens * (correction?.output ?? 1) * high) }
  }

  private async runBatch(
    batch: AiBatch,
    request: TranslateBatchRequest,
    invalidJsonRetried = false,
    retryContext?: RetryContext,
    batchIndex = 1,
    /** Read when used: the count grows when the remaining batches are rechunked */
    batchCount: () => number = () => 1,
    stats?: BatchStats,
    /** Called for a split half: an answer that is invalid twice is returned as `invalid` instead of split again */
    splitHalf = false,
  ): Promise<SplitAttempt> {
    throwIfExecutionStopped(request)
    let collected: BatchResult
    try {
      const response = await this.requestBatch(batch, request, retryContext)
      collected = await this.collect(batch, request, response.items, stats)
    } catch (error) {
      if (NoObjectGeneratedError.isInstance(error)) {
        if (!invalidJsonRetried) {
          return this.runBatch(batch, request, true, {
            ...(error.text !== undefined && { previousAttempt: error.text }),
            problem: 'previous answer was not valid JSON',
          }, batchIndex, batchCount, stats, splitHalf)
        }
        if (stats) stats.troubled = batch.items.length
        const problem = 'response: model returned invalid structured output'
        if (splitHalf) return { translations: [], errors: [], invalid: problem }
        return this.splitBatch(batch, request, problem, batchIndex, batchCount)
      }
      if (NoOutputGeneratedError.isInstance(error)) {
        if (stats) stats.troubled = batch.items.length
        const problem = 'response: model produced no output'
        if (splitHalf) return { translations: [], errors: [], invalid: problem }
        return this.splitBatch(batch, request, problem, batchIndex, batchCount)
      }
      if (error instanceof RequestTimeoutError) {
        if (stats) stats.troubled = batch.items.length
        return this.fail([...batch.idMap.values()].flat(), error.message)
      }
      throw this.providerError(error)
    }
    if (this.config.review !== true || request.skipReview || collected.aborted) return collected
    return this.reviewedOrStopped(collected, () => this.applyReview(batch, request, collected, batchIndex, batchCount))
  }

  private async requestBatch(
    batch: AiBatch,
    request: TranslateBatchRequest,
    context?: RetryContext | ReadonlyMap<string, RetryContext>,
  ): Promise<TranslationOutput> {
    throwIfExecutionStopped(request)
    const start = Date.now()
    const spec = this.planner.translation(batch, request, context)
    const { instructions, payload: prompt, shape } = spec
    if (context === undefined && request.batch) {
      const replay = this.takeReplay(this.batchRequestKey(instructions, prompt, shape))
      const replayed = replay === undefined ? undefined : await this.replayBatchResult(replay, instructions, prompt, shape, request)
      if (replay !== undefined && replayed !== undefined) {
        requireCompleteOutput(replayed)
        const output = TranslationOutputSchema.parse(replayed.output)
        this.appliedReplays.add(replay.customId)
        return output
      }
    }
    const replayOnly = this.state(request).replayOnly
    if (replayOnly !== undefined) throw replayOnly
    logger.debug(`Request ${request.sourceLocale} → ${request.targetLocale}: ${batch.items.length} item(s)`)
    let result: Awaited<ReturnType<typeof generateText>>
    try {
      const planned = await plannedTokens(spec, this.config, this.measures)
      const admitted = await this.admissionTokens(planned, spec.kind, this.modelName, request.targetLocale)
      const cached = this.cachedInstructions(request, this.modelName, instructions, planned.prefixTokens, shape.name)
      result = await withRetry(
        () => this.send(
          { kind: spec.kind, locale: request.targetLocale, items: spec.items.length, planned },
          this.modelName,
          admitted.input,
          admitted.output,
          request.budget,
          request,
          (observe, signal) => this.translationCall(this.model, cached.instructions, instructions, prompt, shape, request, observe, signal),
          cached.cache,
        ),
        {
          ...request,
          retries: this.translationConfig.retries,
          ...(this.random && { random: this.random }),
          shouldRetry: (error, attempt) => this.shouldRetryProvider(error, attempt),
          waitFor: error => this.rateLimitWait(error),
          maxWaitFor: error => this.isRateLimitError(error) ? 120_000 : undefined,
          onRetry: (error, attempt, waitMs) => {
            logger.debug(
              `Retrying translation request in ${formatWait(waitMs)} (${attempt}/${this.translationConfig.retries})`,
            )
            if (this.isRateLimitError(error)) this.translationLimiter.onRateLimited(waitMs)
          },
        },
      )
    } catch (error) {
      throwIfExecutionStopped(request)
      throw this.quotaError(error)
    }
    logger.debug(`Response ${request.sourceLocale} → ${request.targetLocale}: ${batch.items.length} item(s), ${Date.now() - start}ms`)
    requireCompleteOutput(result)
    return TranslationOutputSchema.parse(result.output)
  }

  /** One translation request; batch capture and replay send the same call through their own model */
  private translationCall(model: LanguageModel, sent: Instructions, instructions: string, prompt: string, shape: ResponseShape, request: TranslateBatchRequest, observe?: (source: unknown) => void, signal = request.signal) {
    return generateText({
      onStepEnd: this.info.kind === 'subscription' || observe === undefined ? undefined : observe,
      model: observe === undefined ? model : this.executionModel(model, request, observe),
      abortSignal: signal,
      instructions: sent,
      prompt,
      ...this.temperatureOption(),
      reasoning: clampReasoning(this.config.reasoning, this.meta.minReasoning(this.modelName)),
      maxRetries: 0,
      output: shape.plural
        ? Output.object({ schema: pluralTranslationSchema(shape.categories) })
        : Output.object({ schema: TranslationResponseSchema }),
      providerOptions: { ...this.meta.providerOptions({ instructionsHash: hash(instructions) }), ...this.agentControl(request) },
    })
  }

  private batchRequestKey(instructions: string, prompt: string, shape: ResponseShape): string {
    return sha256(JSON.stringify([this.modelName, shape.name, instructions, prompt]))
  }

  private takeReplay(key: string): BatchReplay | undefined {
    const replay = this.batchReplays.get(key)
    if (replay !== undefined) this.batchReplays.delete(key)
    return replay
  }

  private batchModel(fetch: typeof globalThis.fetch): LanguageModel {
    return this.batchModelFactory?.(fetch) ?? createAnthropic({ apiKey: requireApiKey(this.config), baseURL: this.anthropicEndpoint(), fetch })(this.modelName)
  }

  private anthropicEndpoint(): string {
    return anthropicBaseUrl()
  }

  /**
   * Answers a first-pass request from its batch result: the same call goes through the AI SDK, whose HTTP request is
   * answered with the stored message when its body matches the submitted one. A mismatch is dropped and sent normally.
   */
  private async replayBatchResult(replay: BatchReplay, instructions: string, prompt: string, shape: ResponseShape, request: TranslateBatchRequest): Promise<Awaited<ReturnType<typeof generateText>> | undefined> {
    let matched = false
    const message = { ...replay.message, usage: { ...z.record(z.string(), z.unknown()).catch({}).parse(replay.message.usage), service_tier: 'batch' } }
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      if (typeof init?.body !== 'string' || sha256(init.body) !== replay.bodyHash) throw new CapturedRequestSignal('batch result does not match the request')
      matched = true
      return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    // Its usage is counted once for the whole batch (`prepare`), not again here
    try {
      return await this.translationCall(this.batchModel(fetch), instructions, instructions, prompt, shape, request)
    } catch (error) {
      throwIfExecutionStopped(request)
      if (!matched) {
        logger.warn(`Batch result ${replay.customId} does not match its request; translating it synchronously`)
        return undefined
      }
      throw error
    }
  }

  /**
   * First-pass batches. In batch mode a recorded request whose items are all still pending is rebuilt with exactly
   * those items, so its body and its paid result match again after a partial commit; the rest is batched as usual.
   */
  private async firstPassBatches(request: TranslateBatchRequest): Promise<AiBatch[]> {
    const options = { batchSize: this.config.batchSize, maxTokens: Number.MAX_SAFE_INTEGER }
    const recorded = request.batch ? this.batchCompositions.get(request.targetLocale) ?? [] : []
    if (recorded.length === 0) return buildBatches(request.texts, options)
    const byHash = new Map(request.texts.map(text => [batchItemHash(text.id), text]))
    const used = new Set<string>()
    const batches: AiBatch[] = []
    for (const items of recorded) {
      if (!items.every(item => byHash.has(item) && !used.has(item))) continue
      const members = new Set(items)
      const rebuilt = await buildBatches(request.texts.filter(text => members.has(batchItemHash(text.id))), options)
      if (rebuilt.length !== 1) {
        logger.info(`${request.targetLocale}: a recorded batch request of ${items.length} item(s) cannot be rebuilt (batch size changed); they are translated synchronously`)
        continue
      }
      batches.push(rebuilt[0]!)
      for (const item of items) used.add(item)
    }
    const rest = request.texts.filter(text => !used.has(batchItemHash(text.id)))
    return [...batches, ...rest.length > 0 ? await buildBatches(rest, options) : []]
  }

  /** Request bodies of the first pass of each locale, built exactly like `translateBatch` sends them, without a cache marker */
  private async captureBatchRequests(requests: readonly TranslateBatchRequest[]): Promise<{ captured: CapturedRequest[]; betas: string[] }> {
    const captured: CapturedRequest[] = []
    const betas = new Set<string>()
    for (const request of requests) {
      const batches = await this.firstPassBatches({ ...request, batch: true })
      for (const [index, batch] of batches.entries()) {
        throwIfExecutionStopped(request)
        const { instructions, payload: prompt, shape } = this.planner.translation(batch, request)
        let body: string | undefined
        const fetch: typeof globalThis.fetch = async (_input, init) => {
          if (typeof init?.body !== 'string') throw new Error('Unexpected request body')
          body = init.body
          for (const beta of new Headers(init.headers).get('anthropic-beta')?.split(',') ?? []) if (beta.trim()) betas.add(beta.trim())
          throw new CapturedRequestSignal('captured')
        }
        try { await this.translationCall(this.batchModel(fetch), instructions, instructions, prompt, shape, { ...request, signal: undefined }) }
        catch (error) { if (body === undefined) throw error }
        if (body === undefined) throw new Error('Batch request body was not captured')
        const bodyHash = sha256(body)
        const { stream: _stream, ...params } = z.record(z.string(), z.unknown()).parse(JSON.parse(body))
        captured.push({ customId: batchCustomId(request.targetLocale, index + 1, bodyHash), locale: request.targetLocale, bodyHash,
          requestKey: this.batchRequestKey(instructions, prompt, shape), items: [...batch.idMap.values()].flat().map(batchItemHash), params })
      }
    }
    return { captured, betas: [...betas] }
  }

  private batchRunner(stateFile: string, endpoint: string, control: ExecutionControlOptions): BatchRunner {
    const meter = new UsageMeter(this.usageProvider(), this.modelName, this.billing, this.priceLookup)
    const priceOf = (usage: BatchUsage): number | null => {
      const read = usage.cache_read_input_tokens ?? 0
      const write = usage.cache_creation_input_tokens ?? 0
      const price = meter.priceOf({ inputTokens: usage.input_tokens + read + write, outputTokens: usage.output_tokens, cacheReadTokens: read, cacheWriteTokens: write, cacheWrite5mTokens: write })
      return price === null ? null : price * BATCH_PRICE_FACTOR
    }
    return new BatchRunner({
      client: this.batchClientOverride ?? createFetchBatchClient({ apiKey: requireApiKey(this.config), baseURL: endpoint }),
      stateFile, model: this.modelName, endpoint, clock: this.clock, priceOf,
      log: message => logger.info(message),
      ...control,
    })
  }

  private async prepareBatch(request: BatchPrepareRequest): Promise<BatchPrepareResult> {
    const control = { signal: request.signal, deadlineAt: request.deadlineAt, shutdownTimeoutMs: request.shutdownTimeoutMs }
    const runner = this.batchRunner(request.stateFile, this.anthropicEndpoint(), control)
    const recorded = await runner.read()
    this.batchCompositions = new Map()
    for (const record of recorded?.batches ?? []) for (const entry of record.requests) {
      this.batchCompositions.set(entry.locale, [...this.batchCompositions.get(entry.locale) ?? [], entry.items])
    }
    const { captured, betas } = await this.captureBatchRequests(request.requests)
    const run = await runner.run({
      captured, betas, timeoutMs: request.timeoutMs,
      ...(request.adopt === undefined ? {} : { adopt: request.adopt }),
      ...(request.maxCostUsd === undefined ? {} : { maxCostUsd: request.maxCostUsd }),
      ...(request.followUpUsd === undefined ? {} : { followUpUsd: request.followUpUsd }),
      ...(request.batchRequestUsd === undefined ? {} : { batchRequestUsd: request.batchRequestUsd }),
    })
    this.batchReplays = run.stopped === undefined ? run.replays : new Map()
    this.batchSettlement = run.settlement
    this.appliedReplays = new Set()
    const meter = () => new UsageMeter(this.usageProvider(), this.modelName, this.billing, this.priceLookup)
    const total = meter()
    const perLocale = new Map<string, UsageMeter>()
    for (const { locale, usage } of run.billed) {
      total.add(batchUsageSource(usage), this.modelName, undefined, undefined, 'translation')
      if (locale === undefined) continue
      const localeMeter = perLocale.get(locale) ?? meter()
      localeMeter.add(batchUsageSource(usage), this.modelName, undefined, undefined, 'translation')
      perLocale.set(locale, localeMeter)
    }
    return { submitted: run.submitted, resumed: run.resumed, replayable: run.replays.size, counts: run.counts, costUsd: run.costUsd,
      ...(run.earlierCostUsd > 0 ? { earlierCostUsd: run.earlierCostUsd } : {}),
      ...(run.billed.length > 0 ? { usage: total.snapshot(), usageByLocale: Object.fromEntries([...perLocale].map(([locale, item]) => [locale, item.snapshot()])) } : {}),
      ...(run.stopped === undefined ? {} : { stopped: run.stopped }) }
  }

  private cancelBatch(request: BatchControlRequest): Promise<string> {
    const control = { signal: request.signal, deadlineAt: request.deadlineAt, shutdownTimeoutMs: request.shutdownTimeoutMs }
    return this.batchRunner(request.stateFile, this.anthropicEndpoint(), control).cancel(request.mode, request.timeoutMs, request.adopt)
  }

  private async finishBatch(stateFile: string, settledLocales: ReadonlySet<string>): Promise<boolean> {
    const open = this.batchSettlement.filter(request => request.planned && !settledLocales.has(request.locale))
    if (open.length > 0) {
      const applied = open.filter(request => this.appliedReplays.has(request.customId))
      const unapplied = open.length - applied.length
      if (unapplied > 0) logger.info(`Batch record kept: results of ${unapplied} request(s) were paid but not written yet; rerun with --batch to apply them (nothing is submitted again)`)
      if (applied.length > 0) {
        const locales = [...new Set(applied.map(request => request.locale))].join(', ')
        logger.info(`Batch record kept: results of ${applied.length} request(s) were applied, but follow-ups in ${locales} are still open; rerun with --batch to finish them (nothing is submitted again)`)
      }
      return false
    }
    await removeBatchState(stateFile)
    this.batchSettlement = []
    this.appliedReplays.clear()
    return true
  }

  private async retryItem(
    item: AiBatchItem,
    requestIds: string[],
    request: TranslateBatchRequest,
    initialAttempt: ModelText | undefined,
    initialProblem: string,
    initialEcho = false,
    attempts = this.translationConfig.retries,
  ): Promise<BatchResult> {
    let previousAttempt = initialAttempt && attemptText(initialAttempt)
    let problem = initialProblem
    // The problem sent with this attempt is an echo: the model was told to keep names, codes and loanwords
    let echoHinted = initialEcho
    const batch: AiBatch = { items: [item], idMap: new Map([[item.id, requestIds]]) }

    for (let attempt = 0; attempt < attempts; attempt++) {
      throwIfExecutionStopped(request)
      try {
        const response = await this.requestBatch(batch, request, { previousAttempt, problem })
        const rows = reconcileRows([item.id], response.items)
        if (rows.unknown.length) logger.warn('Ignored model output with an unknown id')
        const candidate = rows.accepted.get(item.id)
        if (!candidate) {
          problem = rows.refused.get(item.id) ?? 'id missing from model output'
          continue
        }
        const verified = this.verify(item, candidate, request, requestIds)
        if (verified.ok) return this.fanOut(requestIds, verified.text)
        if (verified.blocked) return this.fail(requestIds, `verify: ${problemOf(verified.failures)}`)
        const onlyEcho = verified.failures.every(failure => failure.code === 'echo')
        if (echoHinted && onlyEcho) {
          const accepted = this.verify(item, candidate, request, requestIds, false)
          if (accepted.ok) {
            logger.debug(`${request.targetLocale}: accepted an echo of item ${item.id} after a single-item request`)
            return { ...this.fanOut(requestIds, accepted.text), acceptedEchoIds: requestIds }
          }
        }
        echoHinted = verified.failures.some(failure => failure.code === 'echo')
        previousAttempt = attemptText(candidate)
        problem = problemOf(verified.failures)
      } catch (error) {
        if (NoObjectGeneratedError.isInstance(error) || NoOutputGeneratedError.isInstance(error)) {
          if (NoObjectGeneratedError.isInstance(error)) {
            previousAttempt = error.text
          }
          problem = 'model returned invalid structured output'
          continue
        }
        throw this.providerError(error)
      }
    }

    const prefix = problem === 'id missing from model output' || problem === 'duplicate id in model output' ? 'response' : 'verify'
    return this.fail(requestIds, `${prefix}: ${problem} after ${this.translationConfig.retries} attempts`)
  }

  private async splitBatch(
    batch: AiBatch,
    request: TranslateBatchRequest,
    singletonError: string,
    batchIndex: number,
    batchCount: () => number,
  ): Promise<BatchResult> {
    if (batch.items.length === 1) {
      return this.fail(batch.idMap.get(batch.items[0]!.id) ?? [], singletonError)
    }
    const middle = Math.ceil(batch.items.length / 2)
    const halves = [batch.items.slice(0, middle), batch.items.slice(middle)]
      .map(items => ({
        items,
        idMap: new Map(items.map(item => [item.id, batch.idMap.get(item.id) ?? []])),
      }))
    const results: BatchResult[] = []
    if (this.translationConfig.failureMode === 'abort') {
      for (const half of halves) {
        try {
          const result = await this.runBatch(half, request, false, undefined, batchIndex, batchCount)
          results.push(result)
          if (result.aborted) return this.mergeResults(results, result.aborted)
        } catch (error) {
          if (isAdmissionStop(error)) {
            return this.mergeResults(results, error)
          }
          throw error
        }
      }
    } else {
      const settled = await Promise.allSettled(halves.map(half => this.runBatch(half, request, false, undefined, batchIndex, batchCount, undefined, true)))
      // Both halves invalid again: the model fails this batch as a whole, splitting further would only multiply requests
      if (settled.every(result => result.status === 'fulfilled' && result.value.invalid !== undefined)) {
        return this.fail([...batch.idMap.values()].flat(), `${singletonError} (also in both halves; not split further)`)
      }
      return this.mergeSettled(await Promise.allSettled(settled.map(async (result, index) => {
        if (result.status === 'rejected') throw result.reason
        const { invalid, ...value } = result.value
        return invalid === undefined ? value : this.splitBatch(halves[index]!, request, invalid, batchIndex, batchCount)
      })))
    }
    return this.mergeResults(results)
  }

  private async collect(
    batch: AiBatch,
    request: TranslateBatchRequest,
    output: TranslationOutput['items'],
    stats?: BatchStats,
  ): Promise<BatchResult> {
    const rows = reconcileRows(batch.items.map(item => item.id), output)
    if (rows.unknown.length) {
      logger.warn('Ignored model output with an unknown id')
    }
    // Echoes of a larger batch go to a smaller batch; a single item's echo gets a single-item request with the echo hint
    const echoed: EchoedItem[] | undefined = batch.items.length > 1 ? [] : undefined
    const process = (item: AiBatchItem): Promise<BatchResult> =>
      this.collectItem(item, batch.idMap.get(item.id) ?? [], request, rows.accepted.get(item.id), echoed, stats, rows.refused.get(item.id))
    const collected = await this.runSequentialOrSettled(batch.items, process)
    if (collected.aborted || !echoed || echoed.length === 0) return collected
    const retried = await this.runSequentialOrSettled([echoed], entries => this.retryEchoed(batch, request, entries))
    return this.mergeResults([collected, retried], retried.aborted)
  }

  private mergeSettled(settled: PromiseSettledResult<BatchResult>[]): BatchResult {
    const results: BatchResult[] = []
    let aborted: StopError | undefined
    let failure: unknown
    for (const result of settled) {
      if (result.status === 'fulfilled') {
        results.push(result.value)
        aborted ??= result.value.aborted
      } else if (isAdmissionStop(result.reason)) {
        aborted ??= result.reason
      } else {
        failure ??= result.reason
      }
    }
    if (!aborted && failure !== undefined) throw failure
    return this.mergeResults(results, aborted)
  }

  /** A fatal review error (model not found, auth) keeps the paid translations unreviewed and stops the call */
  private async reviewedOrStopped(collected: BatchResult, review: () => Promise<BatchResult>): Promise<BatchResult> {
    try {
      return await review()
    } catch (error) {
      if (!keepsTranslations(error)) throw error
      return { ...collected, aborted: error }
    }
  }

  private mergeResults(results: BatchResult[], aborted?: StopError): BatchResult {
    const acceptedEchoIds = results.flatMap(result => result.acceptedEchoIds ?? [])
    return {
      translations: results.flatMap(result => result.translations),
      errors: results.flatMap(result => result.errors),
      ...(aborted && { aborted }),
      ...(acceptedEchoIds.length > 0 && { acceptedEchoIds }),
    }
  }

  /**
   * Accepts a verified answer. Echoes keep their own path (smaller batches, then a single-item request with the echo
   * hint); any other item to retry goes to the call's collected retries (`retryCollected`).
   */
  private async collectItem(
    item: AiBatchItem,
    requestIds: string[],
    request: TranslateBatchRequest,
    translated: ModelText | undefined,
    echoed?: EchoedItem[],
    stats?: BatchStats,
    responseProblem = 'id missing from model output',
  ): Promise<BatchResult> {
    const deferred: BatchResult = { translations: [], errors: [] }
    // Abort mode stops at the first item that fails all attempts, before another batch starts; no retries fail at once
    const collectRetries = this.translationConfig.failureMode !== 'abort' && this.translationConfig.retries >= 1
    if (translated === undefined) {
      if (stats) stats.troubled++
      if (!collectRetries) return this.retryItem(item, requestIds, request, undefined, responseProblem)
      this.state(request).retries.push({ item, requestIds, problem: responseProblem, failure: 'response' })
      return deferred
    }
    const verified = this.verify(item, translated, request, requestIds)
    if (verified.ok) return this.fanOut(requestIds, verified.text)
    if (stats) stats.troubled++
    const problem = problemOf(verified.failures)
    if (verified.blocked) return this.fail(requestIds, `verify: ${problem}`)
    if (verified.failures.some(failure => failure.code === 'echo')) {
      if (echoed) {
        echoed.push({ item, attempt: translated, problem })
        return deferred
      }
      return this.retryItem(item, requestIds, request, translated, problem, true)
    }
    if (!collectRetries) return this.retryItem(item, requestIds, request, translated, problem)
    this.state(request).retries.push({ item, requestIds, attempt: translated, problem, failure: verified.failures[0]?.code ?? 'verify' })
    return deferred
  }

  /**
   * Sends the call's collected retries, RETRY_BATCH_SIZE items per request, each item with its earlier attempt and
   * problem. An item that fails again continues alone with the remaining attempts (`retryItem`); an echo is accepted
   * only there, after a single-item request with the echo hint. Not in abort mode, which retries at once.
   */
  private async retryCollected(request: TranslateBatchRequest): Promise<BatchResult> {
    const retries = this.state(request).retries.splice(0)
    const groups: DeferredRetry[][] = []
    for (let index = 0; index < retries.length; index += RETRY_BATCH_SIZE) groups.push(retries.slice(index, index + RETRY_BATCH_SIZE))
    if (groups.length > 0) logger.debug(`${request.targetLocale}: ${retries.length} item(s) retried in ${groups.length} request(s)`)
    return this.runSequentialOrSettled(groups, async (group) => {
      const result = await this.retryGroup(group, request)
      if (this.config.review !== true || request.skipReview || result.aborted) return result
      const items = group.map((entry, index) => ({ ...entry.item, id: String(index + 1) }))
      return this.reviewedOrStopped(result, () => this.applyReview({ items, idMap: new Map(items.map((item, index) => [item.id, group[index]!.requestIds])) }, request, result, 1, () => 1))
    })
  }

  private async retryGroup(group: DeferredRetry[], request: TranslateBatchRequest): Promise<BatchResult> {
    const alone = (entry: DeferredRetry, attempt: ModelText | undefined, problem: string, echo: boolean, attempts?: number) =>
      this.retryItem(entry.item, entry.requestIds, request, attempt, problem, echo, attempts)
    const [only] = group
    if (group.length === 1 && only !== undefined) return alone(only, only.attempt, only.problem, false)
    // Item ids are numbered per batch, so the collected request numbers its items again
    const items = group.map((entry, index) => ({ ...entry.item, id: String(index + 1) }))
    const batch: AiBatch = { items, idMap: new Map(items.map((item, index) => [item.id, group[index]!.requestIds])) }
    const contexts = new Map(group.map((entry, index) => [String(index + 1), {
      ...(entry.attempt !== undefined && { previousAttempt: attemptText(entry.attempt) }),
      problem: entry.problem,
    }]))
    let output: TranslationOutput['items']
    try {
      output = (await this.requestBatch(batch, request, contexts)).items
    } catch (error) {
      if (NoObjectGeneratedError.isInstance(error) || NoOutputGeneratedError.isInstance(error)) {
        return this.runSequentialOrSettled(group, entry => alone(entry, entry.attempt, entry.problem, false, this.translationConfig.retries - 1))
      }
      throw this.providerError(error)
    }
    const rows = reconcileRows(items.map(item => item.id), output)
    if (rows.unknown.length) logger.warn('Ignored model output with an unknown id')
    const remaining = this.translationConfig.retries - 1
    const outcomes = group.map((entry, index) => {
      const id = String(index + 1)
      const candidate = rows.accepted.get(id)
      if (!candidate) return { entry, problem: rows.refused.get(id) ?? 'id missing from model output', failure: 'response' }
      const verified = this.verify(entry.item, candidate, request, entry.requestIds)
      if (verified.ok) return { entry, text: verified.text }
      return { entry, candidate, problem: problemOf(verified.failures), failure: verified.failures[0]?.code ?? 'verify', echo: verified.failures.some(failure => failure.code === 'echo'), blocked: verified.blocked === true }
    })
    // Failing again the same way for most of the request: single-item requests would most likely fail too
    const repeated = new Map<string, number>()
    for (const outcome of outcomes) {
      // Missing rows and echoes keep their single-item requests: those usually fix them
      if (outcome.failure !== undefined && outcome.failure === outcome.entry.failure && outcome.failure !== 'echo' && outcome.failure !== 'response') repeated.set(outcome.failure, (repeated.get(outcome.failure) ?? 0) + 1)
    }
    const persistent = group.length >= PERSISTENT_FAILURE_MIN_ITEMS
      ? [...repeated].find(([, count]) => count > group.length * PERSISTENT_FAILURE_SHARE)?.[0]
      : undefined
    if (persistent !== undefined) logger.info(`${request.targetLocale}: ${repeated.get(persistent)} of ${group.length} retried item(s) failed the same way again (${persistent}); not retried alone`)
    return this.runSequentialOrSettled(outcomes, async (outcome) => {
      if (outcome.text !== undefined) return this.fanOut(outcome.entry.requestIds, outcome.text)
      if (outcome.blocked) return this.fail(outcome.entry.requestIds, `verify: ${outcome.problem}`)
      if (persistent !== undefined && outcome.failure === persistent && outcome.entry.failure === persistent) {
        return this.fail(outcome.entry.requestIds, `verify: ${outcome.problem} after 2 attempts; not retried alone (most items of the request failed the same way)`)
      }
      return alone(outcome.entry, outcome.candidate ?? outcome.entry.attempt, outcome.problem, outcome.echo ?? false, remaining)
    })
  }

  private verify(item: AiBatchItem, answer: ModelText, request: TranslateBatchRequest, requestIds: readonly string[], checkEcho = true): VerifyResult {
    const categories = formCategories(item)
    const verified = verifyItem({
      source: item.value,
      translation: answer.text,
      ...(categories !== undefined && { formCategories: categories, forms: answer.forms ?? [] }),
      maxLength: item.maxLength,
      pipePluralForms: item.pipePluralForms,
      pipePluralCategories: item.pipePluralCategories,
      countMessage: item.countMessage,
      pluralProfile: item.pluralProfile,
      pluralFormIndex: item.pluralFormIndex,
      countVariables: item.countVariables,
      protectVueI18nSyntax: this.protectVueI18nSyntax,
      interpolation: this.interpolation,
      ...(checkEcho && { echo: this.echoOptions(item, request) }),
      textChecks: this.textChecks(request.targetLocale),
      admit: text => this.withinAdmissionBudget(request, this.admit(request, requestIds, item.value, text, 'translation')),
    })
    if (verified.ok && verified.collapsedForms) this.state(request).collapsedForms++
    if (verified.ok && verified.droppedForms) this.state(request).droppedForms++
    if (verified.ok && verified.repairedEncoding) this.state(request).repairedEncoding++
    return verified
  }

  /** Admission through the engine's callback, else the admission-stage text checks */
  private admit(scope: ReviewScope, requestIds: readonly string[], source: string, text: string, producer: 'translation' | 'review'): AdmissionResult {
    return scope.admit === undefined
      ? textAdmission(source, text, scope.targetLocale, this.qa)
      : firstRefusal(scope.admit(new Map(requestIds.map(id => [id, text])), producer), requestIds)
  }

  /** Past the soft budget, a refusal for soft findings only is accepted; qa still reports them */
  private withinAdmissionBudget(request: TranslateBatchRequest, result: AdmissionResult): AdmissionResult {
    if (result.ok || result.disposition === 'block' || !result.failures.every(failure => SOFT_CHECKS.has(failure.code))) return result
    const state = this.state(request)
    const budget = Math.max(SOFT_RETRY_MIN, Math.ceil(request.texts.length * SOFT_RETRY_SHARE))
    if (state.softRetries < budget) {
      state.softRetries++
      return result
    }
    state.softAccepted++
    return { ok: true }
  }

  private textChecks(targetLocale: string): TextChecks {
    return {
      targetLocale,
      encoding: severityFor(this.qa, 'encoding', targetLocale) !== 'off',
      script: severityFor(this.qa, 'script', targetLocale) !== 'off',
      quotes: severityFor(this.qa, 'quotes', targetLocale) !== 'off',
      invisible: severityFor(this.qa, 'invisible', targetLocale) !== 'off',
      allow: localeListFor(this.qa.script?.allow, targetLocale),
    }
  }

  private echoOptions(item: AiBatchItem, request: ReviewScope): EchoOptions {
    return {
      sourceLocale: request.sourceLocale,
      targetLocale: request.targetLocale,
      threshold: this.config.echoThreshold,
      allowlist: localeListFor(this.qa.unchangedAllowlist, request.targetLocale),
      glossary: this.config.glossary[request.targetLocale] ?? {},
      rawSource: detokenize(item.value, this.interpolation),
    }
  }

  /**
   * Re-requests echoed items in halves; a single item gets a request of its own with the echo hint
   * and is accepted when it echoes again (names, codes, loanwords). Large batches tend to return the source unchanged.
   */
  private async retryEchoed(batch: AiBatch, request: TranslateBatchRequest, echoed: EchoedItem[]): Promise<BatchResult> {
    const [only] = echoed
    if (echoed.length === 1 && only !== undefined) {
      const { item, attempt, problem } = only
      return this.retryItem(item, batch.idMap.get(item.id) ?? [], request, attempt, problem, true)
    }
    const middle = Math.ceil(echoed.length / 2)
    const halves = [echoed.slice(0, middle), echoed.slice(middle)]
    const run = async (half: EchoedItem[]): Promise<BatchResult> => {
      if (half.length === 1) return this.retryEchoed(batch, request, half)
      const items = half.map(entry => entry.item)
      const subBatch: AiBatch = {
        items,
        idMap: new Map(items.map(item => [item.id, batch.idMap.get(item.id) ?? []])),
      }
      logger.debug(`${request.targetLocale}: ${items.length} echoed item(s) re-requested in a smaller batch`)
      let output: TranslationOutput['items']
      try {
        output = (await this.requestBatch(subBatch, request)).items
      } catch (error) {
        if (NoObjectGeneratedError.isInstance(error) || NoOutputGeneratedError.isInstance(error)) {
          return this.retryEchoed(subBatch, request, half)
        }
        throw this.providerError(error)
      }
      return this.collect(subBatch, request, output)
    }
    return this.runSequentialOrSettled(halves, run)
  }

  private async runSequentialOrSettled<T>(inputs: T[], run: (input: T) => Promise<BatchResult>): Promise<BatchResult> {
    if (this.translationConfig.failureMode !== 'abort') {
      return this.mergeSettled(await Promise.allSettled(inputs.map(run)))
    }
    const results: BatchResult[] = []
    for (const input of inputs) {
      try {
        const result = await run(input)
        results.push(result)
        if (result.aborted) return this.mergeResults(results, result.aborted)
      } catch (error) {
        if (isAdmissionStop(error)) {
          return this.mergeResults(results, error)
        }
        throw error
      }
    }
    return this.mergeResults(results)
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

  private async applyReview(
    batch: AiBatch,
    request: TranslateBatchRequest,
    result: BatchResult,
    batchIndex: number,
    batchCount: () => number,
  ): Promise<BatchResult> {
    const translatedById = new Map(result.translations.map(item => [item.id, item.translatedValue]))
    const items: ReviewItem[] = batch.items.flatMap((item) => {
      const translation = (batch.idMap.get(item.id) ?? [])
        .map(id => translatedById.get(id))
        .find(value => value !== undefined)
      return translation === undefined ? [] : [{ item, translation }]
    })
    try {
      const reviewed = await reviewBatch({
        sourceLocale: this.config.reviewMeaning ? request.sourceLocale : undefined,
        separateDistinctSources: !this.config.reviewMeaning,
        locale: request.targetLocale,
        batchIndex,
        batchCount: batchCount(),
        interpolation: this.interpolation,
        protectVueI18nSyntax: this.protectVueI18nSyntax,
        echo: item => this.echoOptions(item, request),
        textChecks: this.textChecks(request.targetLocale),
        admit: (item, text) => this.admit(request, batch.idMap.get(item.id) ?? [], item.value, text, 'review'),
        request: reviewItems => this.requestReview(batch, request, reviewItems, false),
        read: spec => this.sendReviewSpec(spec, request).then(result => meaningReadingsSchema.parse(result)),
        reviewModel: this.config.reviewModel ?? this.modelName,
        retryUnresolved: this.translationConfig.retries > 0,
        isStopError: error => isExecutionStopped(error) || error instanceof QuotaExhaustedError
          || error instanceof BudgetExhaustedError
          || error instanceof FatalAiError
          || error instanceof ConfigError,
      }, items)
      if (reviewed.interrupted) {
        const { error } = reviewed.interrupted
        if (!isAdmissionStop(error)) throw error
        result = { ...result, aborted: error }
      }
      for (const item of reviewed.unresolved ?? []) {
        for (const id of batch.idMap.get(item.id) ?? []) this.state(request).unresolved.set(id, item.reason)
      }
      for (const id of [...reviewed.confirmed, ...reviewed.corrections.keys()]) {
        for (const member of batch.idMap.get(id) ?? []) this.state(request).reviewedIds.add(member)
      }
      if (reviewed.corrections.size === 0) return result
      const canonicalByRequestId = new Map<string, string>()
      for (const [canonicalId, requestIds] of batch.idMap) {
        for (const requestId of requestIds) canonicalByRequestId.set(requestId, canonicalId)
      }
      return {
        ...result,
        translations: result.translations.map((translation) => {
          const canonicalId = canonicalByRequestId.get(translation.id)
          const correction = canonicalId === undefined ? undefined : reviewed.corrections.get(canonicalId)
          return correction === undefined ? translation : { ...translation, translatedValue: correction }
        }),
      }
    } catch (error) {
      if (isAdmissionStop(error)) {
        return { ...result, aborted: error }
      }
      throw error
    }
  }

  /**
   * `review: 'flagged'`: run the qa warning checks on every translation and send only the flagged
   * items to the review model, regrouped into review batches across the translation batches.
   */
  private async reviewFlagged(
    request: TranslateBatchRequest,
    translations: BatchResult['translations'],
  ): Promise<{
    translations: BatchResult['translations']
    /** A fatal error (review model not found, auth) keeps the paid translations unreviewed */
    aborted?: StopError
    /** Flagged items not reviewed after the stop */
    notReviewed: number
    flagged: { flagged: number; total: number }
    /** Values the reviewer confirmed or corrected, with the checks it accepted */
    accepted: Array<{ id: string; checks: string[] }>
  }> {
    const translatedById = new Map(translations.map(item => [item.id, item.translatedValue]))
    const unchangedElsewhere = request.unchangedElsewhere
    const flagsOf = (text: TranslateBatchRequest['texts'][number], translated: string) => flagTranslation(text.value, translated, {
      targetLocale: request.targetLocale,
      interpolation: this.interpolation,
      protectVueI18nSyntax: this.protectVueI18nSyntax,
      glossary: this.config.glossary,
      qa: this.qa,
    }, request.leftover && {
      index: request.leftover.index,
      ...(request.leftover.otherTargets && { otherTargets: request.leftover.otherTargets(text.id) }),
    }, {
      id: text.id,
      ...(request.consistency && { consistency: request.consistency }),
      ...(unchangedElsewhere && { unchangedElsewhere: () => unchangedElsewhere(text.id) }),
    })
    const flagsById = new Map<string, string[]>()
    const checksById = new Map<string, string[]>()
    const flaggedTexts = request.texts.filter((text) => {
      const translated = translatedById.get(text.id)
      if (translated === undefined) return false
      const accepted = request.reviewedChecks?.(text.id, translated)
      const findings = flagsOf(text, translated).filter(finding => !accepted?.has(finding.check))
      const flags = findings.map(finding => `${finding.check}: ${finding.message}`)
      const conflict = this.config.reviewMeaning && conflictingMeaning(text.value, translated, request.sourceLocale, request.targetLocale)
      if (conflict) flags.push(`The source and translation disagree on ${conflict}. Check this constraint.`)
      if (flags.length === 0) return false
      flagsById.set(text.id, flags)
      checksById.set(text.id, findings.map(finding => finding.check))
      return true
    })
    const flagged = { flagged: flaggedTexts.length, total: request.texts.length }
    let run: ReviewRun
    try {
      run = await this.runReviewBatches(request, flaggedTexts, translatedById, flagsById, {
        describe: requests => `review flagged ${flaggedTexts.length} of ${request.texts.length} item(s), ${requests} review request(s)`,
      })
    } catch (error) {
      if (!keepsTranslations(error)) throw error
      return { translations, aborted: error, notReviewed: flaggedTexts.length, flagged, accepted: [] }
    }
    const accepted = run.confirmed.map(id => ({ id, checks: checksById.get(id) ?? [] }))
    for (const text of flaggedTexts) {
      const correction = run.corrected.get(text.id)
      if (correction !== undefined) accepted.push({ id: text.id, checks: flagsOf(text, correction).map(finding => finding.check) })
    }
    return {
      translations: translations.map((translation) => {
        const correction = run.corrected.get(translation.id)
        return correction === undefined ? translation : { ...translation, translatedValue: correction }
      }),
      ...(run.aborted && { aborted: run.aborted }),
      notReviewed: run.notSent,
      flagged,
      accepted,
    }
  }

  /**
   * Review requests for items with flags, in batches of `batchSize`; the translation of each batch
   * item is the one of its first request id, its flags the union of the flags of all its request ids.
   */
  private async runReviewBatches(
    request: ReviewScope,
    texts: TranslateBatchRequest['texts'],
    translatedById: ReadonlyMap<string, string>,
    flagsById: ReadonlyMap<string, string[]>,
    options: {
      groupKey?: (text: TranslateBatchRequest['texts'][number]) => string
      /** Log line after the locale, given the number of review requests */
      describe?: (requests: number) => string
    } = {},
  ): Promise<ReviewRun> {
    const batches = await buildBatches(texts, {
      batchSize: this.config.batchSize,
      maxTokens: Number.MAX_SAFE_INTEGER,
      ...(options.groupKey && { groupKey: options.groupKey }),
    })
    const reviewInstructions = this.instructionsFor(request.targetLocale).flaggedReview
    this.planPrefix(request, this.config.reviewModel ?? this.modelName, batches, 'review', reviewInstructions, request.targetLocale)
    const line = options.describe?.(batches.length) ?? `review ${texts.length} item(s), ${batches.length} review request(s)`
    logger.info(`${request.targetLocale}: ${line}`)
    const run: ReviewRun = { corrected: new Map(), dropped: 0, failed: 0, notSent: 0, confirmed: [] }
    if (batches.length === 0) return run
    const settled = await mapConcurrent(
      batches,
      this.concurrency(),
      async (batch, index) => {
        const requestIds = [...batch.idMap.values()].reduce((total, ids) => total + ids.length, 0)
        const fatal = this.state(request).fatalError
        if (fatal instanceof BillingAiError) run.aborted ??= fatal
        else if (fatal) throw fatal
        if (run.aborted) {
          run.notSent += requestIds
          return
        }
        const items: ReviewItem[] = batch.items.flatMap((item) => {
          const groupIds = batch.idMap.get(item.id) ?? []
          const requestId = groupIds[0]
          const translation = requestId === undefined ? undefined : translatedById.get(requestId)
          if (requestId === undefined || translation === undefined) return []
          const flags = [...new Set(groupIds.flatMap(id => flagsById.get(id) ?? []))]
          return [{ item, translation, flags }]
        })
        try {
          const reviewed = await reviewBatch({
            sourceLocale: this.config.reviewMeaning ? request.sourceLocale : undefined,
            locale: request.targetLocale,
            batchIndex: index + 1,
            batchCount: batches.length,
            interpolation: this.interpolation,
            protectVueI18nSyntax: this.protectVueI18nSyntax,
            echo: item => this.echoOptions(item, request),
            textChecks: this.textChecks(request.targetLocale),
            admit: (item, text) => this.admit(request, batch.idMap.get(item.id) ?? [], item.value, text, 'review'),
            request: reviewItems => this.requestReview(batch, request, reviewItems, true),
            read: spec => this.sendReviewSpec(spec, request).then(result => meaningReadingsSchema.parse(result)),
            reviewModel: this.config.reviewModel ?? this.modelName,
            flagged: true,
            retryUnresolved: this.translationConfig.retries > 0,
            isStopError: error => isExecutionStopped(error) || error instanceof QuotaExhaustedError
              || error instanceof BudgetExhaustedError
              || error instanceof FatalAiError
              || error instanceof ConfigError,
          }, items)
          for (const item of reviewed.unresolved ?? []) {
            for (const id of batch.idMap.get(item.id) ?? []) this.state(request).unresolved.set(id, item.reason)
          }
          if (!reviewed.failed) {
            const accepted = new Set([...reviewed.corrections.keys(), ...reviewed.confirmed])
            run.dropped += items.reduce((count, item) => count + (accepted.has(item.item.id) ? 0 : batch.idMap.get(item.item.id)?.length ?? 0), 0)
          }
          if (reviewed.failed) run.failed += requestIds
          for (const [id, text] of reviewed.corrections) {
            for (const requestId of batch.idMap.get(id) ?? []) run.corrected.set(requestId, text)
          }
          for (const id of reviewed.confirmed) run.confirmed.push(...batch.idMap.get(id) ?? [])
        } catch (error) {
          if (isAdmissionStop(error)) {
            run.aborted ??= error
            run.notSent += requestIds
            return
          }
          if (error instanceof FatalAiError || error instanceof ConfigError) this.state(request).fatalError ??= error
          throw error
        }
      },
      request,
    )
    const fatal = this.state(request).fatalError
    if (fatal && !(fatal instanceof BillingAiError)) throw fatal
    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason
    }
    return run
  }

  private async requestReview(
    batch: AiBatch,
    request: ReviewScope,
    items: ReviewItem[],
    flagged: boolean,
  ): Promise<ReviewOutput> {
    const start = Date.now()
    const reviewBatchValue: AiBatch = {
      ...batch,
      items: items.map(item => item.item),
      idMap: new Map(items.map(item => [item.item.id, batch.idMap.get(item.item.id) ?? []])),
    }
    const spec = this.planner.review(reviewBatchValue, request, new Map(items.map(item => [item.item.id, item.translation])), flagged,
      new Map(items.flatMap(item => item.flags ? [[item.item.id, item.flags]] : [])))
    const output = ReviewOutputSchema.parse(await this.sendReviewSpec(spec, request))
    logger.debug(`Review response ${request.sourceLocale} → ${request.targetLocale}: ${output.corrections.length} correction(s), ${Date.now() - start}ms`)
    return output
  }

  private async sendReviewSpec(spec: RequestSpec, request: ReviewScope): Promise<unknown> {
    const reviewModelName = spec.model
    const { instructions: reviewInstructions, payload: prompt, shape } = spec
    const planned = await plannedTokens(spec, this.config, this.measures)
    const admitted = await this.admissionTokens(planned, spec.kind, reviewModelName, request.targetLocale)
    const cached = this.cachedInstructions(request, reviewModelName, reviewInstructions, planned.prefixTokens, shape.name)
    logger.debug(`Review request ${request.sourceLocale} → ${request.targetLocale}: ${spec.items.length} item(s)`)
    try {
      const result = await withRetry(
        () => this.send(
          { kind: spec.kind, locale: request.targetLocale, items: spec.items.length, planned },
          reviewModelName,
          admitted.input,
          admitted.output,
          request.budget,
          request,
          (observe, signal) => generateText({
            onStepEnd: this.info.kind === 'subscription' ? undefined : observe,
            model: this.executionModel(this.reviewModel, request, observe),
            abortSignal: signal,
            instructions: cached.instructions,
            prompt,
            ...this.temperatureOption(reviewModelName),
            reasoning: clampReasoning(
              this.config.reviewReasoning,
              this.meta.minReasoning(reviewModelName),
            ),
            maxRetries: 0,
            output: shape.name === 'meaning-reading' ? Output.object({ schema: meaningReadingsSchema }) : shape.plural
              ? Output.object({ schema: pluralReviewSchema(shape.categories, this.config.reviewMeaning) })
              : Output.object({ schema: this.config.reviewMeaning ? reviewModelSchema : ReviewResponseSchema }),
            providerOptions: { ...this.meta.providerOptions({ instructionsHash: hash(reviewInstructions) }), ...this.agentControl(request) },
          }),
          cached.cache,
        ),
        {
          ...request,
          retries: this.translationConfig.retries,
          ...(this.random && { random: this.random }),
          shouldRetry: (error, attempt) => this.shouldRetryProvider(error, attempt),
          waitFor: error => this.rateLimitWait(error),
          maxWaitFor: error => this.isRateLimitError(error) ? 120_000 : undefined,
          onRetry: (error, attempt, waitMs) => {
            logger.debug(
              `Retrying review request in ${formatWait(waitMs)} (${attempt}/${this.translationConfig.retries})`,
            )
            if (this.isRateLimitError(error)) this.reviewLimiter.onRateLimited(waitMs)
          },
        },
      )
      requireCompleteOutput(result)
      return result.output
    } catch (error) {
      throwIfExecutionStopped(request)
      if (this.meta.classifyFatal(error)) throw this.providerError(error, `review model "${reviewModelName}"`)
      throw this.quotaError(error)
    }
  }

  /**
   * Instructions as a cached prompt prefix where the provider needs an explicit marker (Anthropic), caching is on and
   * the prefix reaches the model's minimum; `schema` names the output schema, which is part of the cached prefix.
   */
  private cachedInstructions(control: ExecutionControlOptions, model: string, instructions: string, tokens: number, schema: string): { instructions: Instructions; cache?: PromptCachePrefix } {
    if (!this.info.explicitPromptCache || this.config.promptCache === false || !cachesPrefix(model, tokens)) return { instructions }
    const key = promptCacheKey(model, schema, instructions)
    const now = this.clock.now()
    const last = this.sentPrefixes.get(key)
    this.sentPrefixes.set(key, now)
    const recent = last !== undefined && now - last < PROMPT_CACHE_TTL_MS
    // Writing costs more than plain input; a prefix that no other request is likely to read is sent unmarked
    if ((this.state(control).prefixUses.get(key) ?? 0) <= 1 && !recent) return { instructions }
    return {
      instructions: { role: 'system', content: instructions, providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } },
      cache: { key, tokens },
    }
  }

  /** Planned translation requests of a call, and with `review: true` one review request per batch */
  private planPrefixes(control: ExecutionControlOptions, batches: readonly AiBatch[], locale: string, request?: TranslateBatchRequest): void {
    const instructions = this.instructionsFor(locale)
    // Batch results answer their requests without a marker; only the synchronous ones count
    const synchronous = request?.batch && this.batchReplays.size > 0
      ? batches.filter((batch) => {
          const spec = this.planner.translation(batch, request)
          return !this.batchReplays.has(this.batchRequestKey(spec.instructions, spec.payload, spec.shape))
        })
      : batches
    this.planPrefix(control, this.modelName, synchronous, 'translation', instructions.translation, locale)
    if (this.config.review === true) this.planPrefix(control, this.config.reviewModel ?? this.modelName, batches, 'review', instructions.review, locale)
  }

  private planPrefix(control: ExecutionControlOptions, model: string, batches: readonly AiBatch[], kind: 'translation' | 'review', instructions: string, locale: string): void {
    if (!this.info.explicitPromptCache || this.config.promptCache === false) return
    const uses = this.state(control).prefixUses
    for (const batch of batches) {
      const key = promptCacheKey(model, responseShape(kind, batch.items, locale).name, instructions)
      uses.set(key, (uses.get(key) ?? 0) + 1)
    }
  }

  private instructionsFor(locale: string) {
    return this.planner.instructionsFor(locale)
  }

  private executionModel(model: LanguageModel, control: ExecutionControlOptions, observe: (source: unknown) => void): LanguageModel {
    if (this.info.kind !== 'subscription' || typeof model === 'string') return model
    return wrapLanguageModel({ model, middleware: {
      specificationVersion: 'v4',
      wrapGenerate: ({ doGenerate }) => trackExecutionCleanup(Promise.resolve(doGenerate()).then(result => {
        observe(result)
        return result
      }, (error: unknown) => {
        observe(error)
        throw error
      }), control),
    } })
  }

  private agentControl(control: ExecutionControlOptions): Record<string, Record<string, number>> {
    if (this.info.kind !== 'subscription') return {}
    return { lexaflow: {
      ...(control.deadlineAt === undefined ? {} : { deadlineAt: control.deadlineAt }),
      ...(control.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: control.shutdownTimeoutMs }),
    } }
  }

  private temperatureOption(model = this.modelName): { temperature?: number } {
    if (this.info.kind === 'subscription' || !acceptsTemperature(model)) return {}
    return { temperature: this.config.temperature }
  }

  private missingPrice(message: string): boolean {
    if (this.billing !== 'subscription') return false
    if (!this.budgetNoticeLogged) {
      this.budgetNoticeLogged = true
      logger.debug(`${message}; continuing because ${this.config.provider} is a subscription`)
    }
    return true
  }

  private async send<T extends {
    usage?: LanguageModelUsage
    response?: { modelId: string }
    providerMetadata?: ProviderMetadata
  }>(
    tag: RequestTag,
    modelName: string,
    estimatedInputTokens: number,
    estimatedOutputTokens: number,
    budget: TranslateBatchRequest['budget'],
    control: ExecutionControlOptions,
    request: (observe: (source: unknown) => void, signal: AbortSignal) => Promise<T>,
    cache?: PromptCachePrefix,
  ): Promise<T> {
    if (cache) {
      let warmup = this.promptCaches.get(control)
      if (!warmup) {
        warmup = new PromptCacheWarmup()
        this.promptCaches.set(control, warmup)
      }
      const prefixes = warmup
      return prefixes.run(cache.key, () => this.sendNow(tag, modelName, estimatedInputTokens, estimatedOutputTokens,
        budget, control, request, { tokens: cache.tokens, warm: prefixes.isWarm(cache.key) }))
    }
    return this.sendNow(tag, modelName, estimatedInputTokens, estimatedOutputTokens, budget, control, request)
  }

  /** `cached`: the instructions are a cached prefix, read when warm and written otherwise (priced for `maxCost`) */
  private async sendNow<T extends {
    usage?: LanguageModelUsage
    response?: { modelId: string }
    providerMetadata?: ProviderMetadata
  }>(
    tag: RequestTag,
    modelName: string,
    estimatedInputTokens: number,
    estimatedOutputTokens: number,
    budget: TranslateBatchRequest['budget'],
    control: ExecutionControlOptions,
    request: (observe: (source: unknown) => void, signal: AbortSignal) => Promise<T>,
    cached?: { tokens: number; warm: boolean },
  ): Promise<T> {
    throwIfExecutionStopped(control)
    const kind = tag.kind === 'review' || tag.kind === 'flagged-review' ? 'review' : 'translation'
    const state = this.state(control)
    const pricingModelId = kind === 'review' ? state.reviewPricingModelId : state.translationPricingModelId
    const prefix = Math.min(cached?.tokens ?? 0, estimatedInputTokens)
    const estimatedPrice = state.usage.priceOf({
      inputTokens: estimatedInputTokens,
      outputTokens: estimatedOutputTokens,
      ...(cached === undefined ? {} : cached.warm
        ? { cacheReadTokens: prefix, cacheWriteTokens: 0 }
        : { cacheReadTokens: 0, cacheWriteTokens: prefix, cacheWrite5mTokens: prefix }),
    }, pricingModelId)
    const usage = state.usage.admissionSnapshot()
    const priceUnknown = estimatedPrice === null || (usage.requests > 0 && usage.paidEquivalentUsd === null)
    const noPriceMessage = `Cannot enforce maxCost: no price data for ${usage.model}`
    if (budget && priceUnknown && !this.missingPrice(noPriceMessage)) {
      throw new BudgetExhaustedError(noPriceMessage)
    }
    const projected = budget && estimatedPrice !== null
      ? budget.spentUsd + (usage.paidEquivalentUsd ?? 0) + state.reservedBudgetUsd + estimatedPrice
      : 0
    if (budget && !priceUnknown && estimatedPrice !== null && !state.usage.canAfford(estimatedPrice, {
      ...budget,
      spentUsd: budget.spentUsd + state.reservedBudgetUsd,
    })) {
      const billed = this.billing === 'paid' ? projected : 0
      const plan = this.billing === 'subscription' ? 'subscription' : `${this.billing} tier`
      throw new BudgetExhaustedError(
        `budget $${budget.maxCostUsd.toFixed(2)} reached at list price ($${projected.toFixed(2)}; billed $${billed.toFixed(2)} on ${plan})`,
      )
    }
    state.reservedBudgetUsd += estimatedPrice ?? 0
    const limiter = kind === 'review' ? this.reviewLimiter : this.translationLimiter
    // Cache reads mostly do not count toward Anthropic's input token limit
    const freeReads = cached !== undefined && !cacheReadsRateLimited(modelName)
    const estimatedTokens = estimatedInputTokens + estimatedOutputTokens - (freeReads && cached.warm ? prefix : 0)
    const limitedTokens = (measured: LanguageModelUsage | undefined): number => measured?.inputTokens === undefined || measured.outputTokens === undefined
      ? estimatedTokens
      : measured.inputTokens + measured.outputTokens - (freeReads ? measured.inputTokenDetails?.cacheReadTokens ?? 0 : 0)
    let reservation: Awaited<ReturnType<TrackedRateLimiter['acquireTracked']>> | undefined
    let dispatched = false
    let attemptIndex: number | undefined
    const observations: UsageObservation[] = []
    const observe = (source: unknown) => {
      observations.push(...usageObservationsOf(source))
      if (attemptIndex !== undefined) state.usage.observe(attemptIndex, observeUsageError(source, observations), modelName)
    }
    const observedSource = (source: unknown) => observations.length ? observeUsageError(source, observations) : source
    const dispatch = async () => {
      throwIfExecutionStopped(control)
      if (state.fatalError instanceof BillingAiError) throw state.fatalError
      if (state.beforeProviderDispatch) {
        await state.beforeProviderDispatch()
        throwIfExecutionStopped(control)
      }
      dispatched = true
      attemptIndex = state.usage.begin(tag.kind)
      const timeoutMs = this.requestTimeoutMs(kind)
      const timeout = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      // Rejects even when the model ignores the abort signal
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new RequestTimeoutError(timeoutMs)
          timeout.abort(error)
          reject(error)
        }, timeoutMs)
      })
      const signal = control.signal === undefined ? timeout.signal : AbortSignal.any([control.signal, timeout.signal])
      const running = request(observe, signal)
      try {
        return await waitForExecution(Promise.race([running, expired]), control)
      } catch (error) {
        throwIfExecutionStopped(control)
        if (!timeout.signal.aborted) {
          if (this.meta.classifyFatal(error) === 'billing') state.fatalError ??= this.billingError()
          throw error
        }
        // An agent run settles once its child process has exited: never retry next to a live one
        if (this.info.kind === 'subscription') {
          const attempt = createExecutionControl(control)
          try {
            trackExecutionCleanup(running, attempt)
            await drainExecutionCleanup(attempt)
          } finally { attempt.dispose() }
        }
        throw new RequestTimeoutError(timeoutMs)
      } finally {
        clearTimeout(timer)
      }
    }
    try {
      const result = await state.slots.run(async () => {
        reservation = await limiter.acquireTracked(estimatedTokens, control)
        throwIfExecutionStopped(control)
        return this.requestSlots ? this.requestSlots.run(dispatch, control) : dispatch()
      }, control)
      limiter.record(limitedTokens(result.usage), reservation)
      state.usage.add(observedSource(result), modelName, listPriceOf(result.providerMetadata), attemptIndex)
      const measured = usageObservationsOf(result)
      this.sample(state, tag, modelName, measured)
      const responseModelId = measured.length === 1 ? measured[0]?.modelId : undefined
      if (responseModelId !== undefined) {
        if (kind === 'review') state.reviewPricingModelId = responseModelId
        else state.translationPricingModelId = responseModelId
      }
      return result
    } catch (error) {
      const usage = NoObjectGeneratedError.isInstance(error) ? error.usage : undefined
      if (reservation !== undefined) {
        if (!dispatched) limiter.release(reservation)
        else limiter.record(limitedTokens(usage), reservation)
      }
      if (dispatched) {
        const source = observedSource(error)
        const unmeasured = usageObservationsOf(source).every(row => row.inputTokens === null && row.outputTokens === null)
        state.usage.add(source, modelName, unmeasured ? this.failedAttemptPrice(error, estimatedPrice) : undefined, attemptIndex)
      }
      throw error
    } finally {
      state.reservedBudgetUsd -= estimatedPrice ?? 0
    }
  }

  /** Adds a measured request to this call's calibration sample of its model, locale and kind */
  private sample(state: CallState, tag: RequestTag, model: string, measured: readonly UsageObservation[]): void {
    if (this.calibration === undefined || this.info.kind === 'subscription') return
    const input = measured.reduce<number | null>((total, row) => total === null || row.inputTokens === null ? null : total + row.inputTokens, 0)
    const output = measured.reduce<number | null>((total, row) => total === null || row.outputTokens === null ? null : total + row.outputTokens, 0)
    if (measured.length === 0 || input === null || output === null) return
    const key = `${model}\0${tag.locale}\0${tag.kind}`
    const sample = state.samples.get(key) ?? { provider: this.config.provider, model, locale: tag.locale, kind: tag.kind, items: 0,
      plannedInputTokens: 0, plannedOutputTokens: 0, measuredInputTokens: 0, measuredOutputTokens: 0 }
    state.samples.set(key, {
      ...sample,
      items: sample.items + tag.items,
      plannedInputTokens: sample.plannedInputTokens + tag.planned.inputTokens,
      plannedOutputTokens: sample.plannedOutputTokens + tag.planned.outputTokens,
      measuredInputTokens: sample.measuredInputTokens + input,
      measuredOutputTokens: sample.measuredOutputTokens + output,
    })
  }

  /** Assumed list price of a failed attempt without usage data: nothing for a rejected or unsent request, else the reserved estimate */
  private failedAttemptPrice(error: unknown, estimatedPrice: number | null): number | undefined {
    const status = this.apiCallError(error)?.statusCode
    if (status !== undefined && status >= 400 && status < 500) return 0
    if (isUnsentNetworkError(error)) return 0
    return estimatedPrice ?? undefined
  }

  private concurrency(): number {
    return Math.min(this.translationConfig.concurrency, this.info.maxConcurrency ?? Infinity)
  }

  private usageProvider(): { name: string; pricingProviderId: string } {
    return { name: this.config.provider, pricingProviderId: PROVIDER_INFO[this.config.provider].pricingProviderId }
  }

  private requestTimeoutMs(kind: 'translation' | 'review'): number {
    if (this.config.requestTimeoutMs !== undefined) return this.config.requestTimeoutMs
    if (this.info.kind === 'subscription') return SUBSCRIPTION_TIMEOUT_MS
    return kind === 'review' ? REVIEW_TIMEOUT_MS : TRANSLATION_TIMEOUT_MS
  }

  private shouldRetryProvider(error: unknown, attempt: number): boolean {
    if (error instanceof RequestTimeoutError) return this.info.kind !== 'subscription' || attempt <= SUBSCRIPTION_TIMEOUT_RETRIES
    if (isExecutionStopped(error) || error instanceof Error && error.name === 'AbortError') return false
    const providerDecision = this.meta.shouldRetry?.(error)
    if (providerDecision !== undefined) return providerDecision
    if (this.meta.classifyFatal(error)) return false
    if (this.meta.isDailyQuotaError(error)) return false
    const callError = this.apiCallError(error)
    if (callError) {
      return callError.statusCode === 429
        || (callError.statusCode === undefined ? callError.isRetryable : callError.statusCode >= 500)
    }
    return isNetworkError(error)
  }

  private apiCallError(error: unknown): APICallError | undefined {
    const unwrapped = RetryError.isInstance(error) ? error.lastError : error
    return APICallError.isInstance(unwrapped) ? unwrapped : undefined
  }

  private isRateLimitError(error: unknown): boolean {
    return this.apiCallError(error)?.statusCode === 429 && !this.meta.isDailyQuotaError(error)
  }

  private rateLimitWait(error: unknown): number | undefined {
    if (!this.isRateLimitError(error)) return undefined
    return Math.min(120_000, this.meta.retryAfterMs(error) ?? 30_000)
  }

  private quotaError(error: unknown): Error {
    if (isExecutionStopped(error)) return error
    if (error instanceof QuotaExhaustedError) return error
    const dailyQuota = this.meta.dailyQuota(error, this.clock.now())
    if (dailyQuota) {
      if (dailyQuota.exhaustedUntil !== undefined) {
        this.quotaPause = { until: dailyQuota.exhaustedUntil, message: dailyQuota.message }
      }
      return new QuotaExhaustedError(dailyQuota.message, 'daily')
    }
    if (this.isRateLimitError(error)) {
      const detail = this.meta.parseErrorBody(error).message ?? errorMessage(error)
      return new QuotaExhaustedError(
        this.meta.persistentRateLimitMessage(this.translationConfig.retries, detail),
        'rate-limit',
      )
    }
    return error instanceof Error ? error : new Error(errorMessage(error))
  }

  private resolveLimits(model: string): { rpm: number; tpm: number; rpd?: number } {
    const defaults = this.meta.limits(this.tier, model)
    return {
      rpm: this.config.rateLimit?.rpm ?? defaults.rpm,
      tpm: this.config.rateLimit?.tpm ?? defaults.tpm,
      ...(this.config.rateLimit?.rpd !== undefined && { rpd: this.config.rateLimit.rpd }),
    }
  }

  private providerError(error: unknown, model = `model "${this.modelName}"`): Error {
    if (isExecutionStopped(error)) return error
    const fatal = this.meta.classifyFatal(error)
    if (fatal === 'billing') return this.billingError()
    const detail = this.meta.parseErrorBody(error).message ?? errorMessage(error)
    const agent = agentError(error)
    if (fatal === 'tool-use') {
      return new FatalAiError(`${TOOL_USE}: ${this.config.provider} attempted to use a tool; run aborted (${detail})`)
    }
    if (fatal === 'sdk-missing' || fatal === 'cli-missing') {
      return (agent && setupError(agent)) ?? new FatalAiError(`${this.config.provider}: ${detail}`)
    }
    if (fatal === 'auth') {
      return new FatalAiError(this.info.kind === 'subscription'
        ? `${this.config.provider}: not logged in to ${this.info.label}; log in to the CLI and retry (${detail})`
        : `${this.config.provider}: Provider rejected API key (${detail})`)
    }
    if (fatal === 'model') return new FatalAiError(`${this.config.provider}: ${model} not found (${detail})`)
    if (fatal === 'unsupported') return new FatalAiError(`${this.config.provider}: ${detail}`)
    return error instanceof Error ? error : new Error(`${this.config.provider}: ${detail}`)
  }

  private billingError(): BillingAiError {
    return new BillingAiError(`${this.config.provider}: HTTP 402 Payment Required. Check the provider account's billing`)
  }

  async checkStatus(options: ExecutionControlOptions = {}): Promise<AdapterStatus> {
    const control = createExecutionControl(options)
    try {
      control.throwIfStopped()
      const apiKey = this.config.apiKey
      const statusRequest = apiKey === undefined ? undefined : this.meta.statusRequest?.(apiKey, this.modelName)
      if (!statusRequest) return { available: true }
      const response = await control.wait(fetch(statusRequest.url, { method: 'GET', headers: statusRequest.headers, signal: control.signal }))
      if (response.ok) return { available: true }
      return { available: false, error: `HTTP ${response.status}` }
    } catch (error) {
      control.throwIfStopped()
      if (isExecutionStopped(error)) throw error
      return { available: false, error: errorMessage(error) }
    } finally {
      control.dispose()
    }
  }

  validateConfig(config: unknown): void {
    const parsed = AiConfigSchema.safeParse(config)
    if (!parsed.success) throw new ConfigError(`Invalid AI config: ${parsed.error.message}`)
  }
}

/** Attaches `store` to an AI adapter; other adapters are returned unchanged */
export function withCalibration(adapter: TranslationAdapter, store: CalibrationStore | undefined): TranslationAdapter {
  if (store !== undefined && adapter instanceof AiAdapter) adapter.useCalibration(store)
  return adapter
}

function abortReason(error: StopError): 'quota' | 'budget' | 'fatal' {
  if (error instanceof BudgetExhaustedError) return 'budget'
  return error instanceof QuotaExhaustedError ? 'quota' : 'fatal'
}

function isQuotaOrBudget(error: unknown): error is QuotaExhaustedError | BudgetExhaustedError {
  return error instanceof QuotaExhaustedError || error instanceof BudgetExhaustedError
}

function isAdmissionStop(error: unknown): error is AdmissionStop {
  return isQuotaOrBudget(error) || error instanceof BillingAiError
}

/** A fatal review error keeps the paid translations; tool use never does */
function keepsTranslations(error: unknown): error is FatalAiError | ConfigError {
  return (error instanceof FatalAiError || error instanceof ConfigError) && !error.message.startsWith(TOOL_USE)
}

function softBudgetDiagnostic(locale: string, accepted: number): MessageDiagnostic {
  return {
    code: 'ADMISSION_SOFT_BUDGET_EXHAUSTED', severity: 'info', locale,
    message: `soft retry budget used up: ${accepted} answer(s) accepted with soft findings; qa reports them`,
  }
}
