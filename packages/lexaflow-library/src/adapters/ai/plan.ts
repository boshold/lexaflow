import type { TranslateBatchRequest } from '../../types/adapter.js'
import type { AiConfig, LexaflowConfig } from '../../types/config.js'
import type { AiBatch, AiBatchItem } from './batcher.js'
import { buildInstructions, buildReviewInstructions, buildReviewPayload, buildUserPayload, hasLocaleInstructions, responseShape } from './prompt.js'
import type { InstructionOptions, ResponseShape, RetryContext } from './prompt.js'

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
  readingCount?: number
  translations?: ReadonlyMap<string, string>
}

export type { RetryContext } from './prompt.js'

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
    return {
      kind: context === undefined ? 'translation' : 'retry',
      model: this.models.translation,
      targetLocale: request.targetLocale,
      instructions: this.instructionsFor(request.targetLocale).translation,
      payload: buildUserPayload(batch, { ...this.scope(request), config: this.config }, context),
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
      translations,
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
