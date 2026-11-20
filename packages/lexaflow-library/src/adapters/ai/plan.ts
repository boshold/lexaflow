import { z } from 'zod'
import type { TranslateBatchRequest } from '../../types/adapter.js'
import type { AiConfig, LexaflowConfig } from '../../types/config.js'
import type { AiBatch, AiBatchItem } from './batcher.js'
import { buildInstructions, buildReviewInstructions, buildReviewPayload, buildUserPayload, hasLocaleInstructions, responseShape } from './prompt.js'
import type { InstructionOptions, ResponseShape } from './prompt.js'

/** What a request is for; usage, estimate and calibration are kept per kind */
export type RequestKind = 'translation' | 'retry' | 'review' | 'flagged-review'

/** One request as it is sent: the adapter sends exactly this, the estimate prices exactly this */
export interface RequestSpec {
  kind: RequestKind
  model: string
  targetLocale: string
  instructions: string
  payload: string
  shape: ResponseShape
  items: AiBatchItem[]
}

export interface RetryContext {
  previousAttempt?: string
  problem: string
}

interface LocaleInstructions {
  translation: string
  review: string
  /** Review of items with qa flags (`review: 'flagged'` and `lexaflow review`) */
  flaggedReview: string
}

type RequestScope = Pick<TranslateBatchRequest, 'sourceLocale' | 'targetLocale' | 'targetPluralForms'>

/** Instruction options of the output format; the adapter and the offline estimate both build them here */
export function aiInstructionOptions(config: Pick<LexaflowConfig, 'outputFormat'> & { output?: { pipePlurals?: 'source' | 'cldr' } }): InstructionOptions {
  const vue = config.outputFormat === 'vue-i18n' || config.outputFormat === 'nuxt-i18n'
  return { pipePlurals: vue, pipePluralCategories: vue && config.output?.pipePlurals === 'cldr' }
}

function isRetryContext(context: RetryContext | ReadonlyMap<string, RetryContext>): context is RetryContext {
  return 'problem' in context && typeof context.problem === 'string'
}

const RetryItemsPayloadSchema = z.looseObject({ items: z.array(z.looseObject({ id: z.string() })) })

function retryPayload(prompt: string, context: RetryContext): string {
  const parsed: unknown = JSON.parse(prompt)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('AI prompt payload must be an object')
  return JSON.stringify({
    ...parsed,
    ...(context.previousAttempt !== undefined && { previousAttempt: context.previousAttempt }),
    problem: context.problem,
  })
}

/** Retry context per item of a collected retry request */
function retryItemsPayload(prompt: string, contexts: ReadonlyMap<string, RetryContext>): string {
  const parsed = RetryItemsPayloadSchema.parse(JSON.parse(prompt))
  return JSON.stringify({
    ...parsed,
    items: parsed.items.map((item) => {
      const context = contexts.get(item.id)
      return context === undefined ? item : {
        ...item,
        ...(context.previousAttempt !== undefined && { previousAttempt: context.previousAttempt }),
        problem: context.problem,
      }
    }),
  })
}

export class RequestPlanner {
  private readonly instructions: LocaleInstructions
  private readonly perLocale = new Map<string, LocaleInstructions>()

  constructor(
    readonly config: AiConfig,
    readonly options: InstructionOptions,
    readonly models: { translation: string; review: string },
  ) {
    this.instructions = this.build()
  }

  instructionsFor(locale: string): LocaleInstructions {
    if (!hasLocaleInstructions(this.config.customInstructions)) return this.instructions
    let built = this.perLocale.get(locale)
    if (!built) {
      built = this.build(locale)
      this.perLocale.set(locale, built)
    }
    return built
  }

  /** First-pass request of a batch, or with `context` a retry (one context, or one per item of a collected retry) */
  translation(batch: AiBatch, request: RequestScope, context?: RetryContext | ReadonlyMap<string, RetryContext>): RequestSpec {
    const base = buildUserPayload(batch, { ...this.scope(request), config: this.config })
    return {
      kind: context === undefined ? 'translation' : 'retry',
      model: this.models.translation,
      targetLocale: request.targetLocale,
      instructions: this.instructionsFor(request.targetLocale).translation,
      payload: context === undefined ? base : isRetryContext(context) ? retryPayload(base, context) : retryItemsPayload(base, context),
      shape: responseShape('translation', batch.items, request.targetLocale),
      items: batch.items,
    }
  }

  /** Review request of `batch`; `translations` and `flags` by batch item id */
  review(batch: AiBatch, request: RequestScope, translations: ReadonlyMap<string, string>, flagged: boolean, flags?: ReadonlyMap<string, string[]>): RequestSpec {
    const instructions = this.instructionsFor(request.targetLocale)
    return {
      kind: flagged ? 'flagged-review' : 'review',
      model: this.models.review,
      targetLocale: request.targetLocale,
      instructions: flagged ? instructions.flaggedReview : instructions.review,
      payload: buildReviewPayload(batch, { ...this.scope(request), config: this.config }, translations, flags),
      shape: responseShape('review', batch.items, request.targetLocale),
      items: batch.items,
    }
  }

  private scope(request: RequestScope): RequestScope {
    return { sourceLocale: request.sourceLocale, targetLocale: request.targetLocale, targetPluralForms: request.targetPluralForms }
  }

  private build(locale?: string): LocaleInstructions {
    const cldr = this.options.pipePluralCategories === true
    return {
      translation: buildInstructions(this.config, { ...this.options, ...(locale === undefined ? {} : { targetLocale: locale }) }),
      review: buildReviewInstructions(this.config, locale, false, cldr),
      flaggedReview: buildReviewInstructions(this.config, locale, true, cldr),
    }
  }
}
