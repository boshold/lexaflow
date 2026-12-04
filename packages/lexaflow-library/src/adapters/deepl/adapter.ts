import * as deepl from 'deepl-node'
import { createExecutionControl, isExecutionStopped, waitForExecution, type ExecutionControlOptions } from '../../core/execution-control.js'
import type {
  TranslationAdapter,
  TranslateBatchRequest,
  TranslateBatchResult,
  AdapterStatus,
} from '../../types/adapter.js'
import type { DeepLConfig, TranslationConfig } from '../../types/config.js'
import { groupByContext } from './context-grouper.js'
import { createBatches } from './batcher.js'
import { toDeepLSource, toDeepLTarget } from './locale.js'
import { DeepLConfigSchema } from './schema.js'
import { mapConcurrent } from '../../utils/concurrency.js'
import { uncertainProviderCost } from '../../core/provider-receipt.js'
import { withRetry } from '../../utils/retry.js'
import { createLogger } from '../../utils/logger.js'
import { ConfigError } from '../../core/errors.js'
import { z } from 'zod'

const logger = createLogger('deepl')

const FormalitySchema = z.enum(['default', 'more', 'less', 'prefer_more', 'prefer_less'])

function isRetryable(error: unknown): boolean {
  if (error instanceof deepl.QuotaExceededError || error instanceof deepl.AuthorizationError) return false
  if (error instanceof deepl.TooManyRequestsError || error instanceof deepl.ConnectionError) return true
  return error instanceof deepl.DeepLError && (error.shouldRetry || (error.httpStatusCode ?? 0) >= 500)
}

export class DeepLAdapter implements TranslationAdapter {
  readonly name = 'deepl'
  private translator: deepl.Translator
  private config: DeepLConfig
  private translationConfig: TranslationConfig
  /** A rejected key fails every later call without a request */
  private fatalError?: Error
  /** An exhausted quota stops every later call without a request */
  private quotaMessage?: string

  constructor(config: DeepLConfig, translationConfig: TranslationConfig) {
    this.config = config
    this.translationConfig = translationConfig
    this.translator = new deepl.Translator(config.apiKey, { maxRetries: 0 })
  }

  async translateBatch(request: TranslateBatchRequest): Promise<TranslateBatchResult> {
    const control = createExecutionControl(request)
    try {
      control.throwIfStopped()
      return await this.translateControlled({ ...request, signal: control.signal })
    } catch (error) {
      control.throwIfStopped()
      throw error
    } finally {
      control.dispose()
    }
  }

  private async translateControlled(request: TranslateBatchRequest): Promise<TranslateBatchResult> {
    if (request.texts.length > 0 && (request.budget !== undefined || this.translationConfig.maxCost !== undefined)) {
      return { translations: [], aborted: { reason: 'budget', message: 'DeepL does not support a USD cap. No request was sent.' } }
    }
    if (this.fatalError) throw this.fatalError
    if (this.quotaMessage !== undefined) return { translations: [], aborted: { reason: 'quota', message: this.quotaMessage } }
    const languages = { source: toDeepLSource(request.sourceLocale), target: toDeepLTarget(request.targetLocale) }
    this.getFormality(request.targetLocale)
    const groups = groupByContext(request.texts)
    const allBatches = groups.flatMap(g => createBatches(g.texts, g.context, this.config.batchSize))

    const translations: Array<{ id: string; translatedValue: string }> = []
    const errors: Array<{ id: string; error: string }> = []
    let billedCharacters = 0
    let unknownProviderCost = false

    const settled = await mapConcurrent(
      allBatches,
      this.translationConfig.concurrency,
      async (batch) => {
        if (this.fatalError) throw this.fatalError
        // Not sent after the quota stop: no translation and no error, so the caller keeps the items pending
        if (this.quotaMessage !== undefined) return { translations: [], billedCharacters: 0 }
        try {
          return await this.translateTexts(batch.texts, request, languages, batch.context)
        } catch (error) {
          if (error instanceof deepl.QuotaExceededError) {
            this.quotaMessage ??= `DeepL: ${error.message}`
            return { translations: [], billedCharacters: 0 }
          }
          if (error instanceof deepl.AuthorizationError) this.fatalError ??= error
          throw error
        }
      },
      { ...request, stopOnError: this.translationConfig.failureMode === 'abort' },
    )
    if (this.fatalError) throw this.fatalError

    for (let i = 0; i < settled.length; i++) {
      const result = settled[i]!
      if (result.status === 'fulfilled') {
        translations.push(...result.value.translations)
        billedCharacters += result.value.billedCharacters
      } else {
        if (isExecutionStopped(result.reason) || this.translationConfig.failureMode === 'abort') {
          throw result.reason
        }
        if (result.reason instanceof deepl.DeepLError && uncertainProviderCost(result.reason)) unknownProviderCost = true
        for (const text of allBatches[i]!.texts) {
          errors.push({
            id: text.id,
            error: result.reason instanceof Error ? result.reason.message : String(result.reason),
          })
        }
      }
    }

    return {
      translations,
      billedCharacters,
      ...(unknownProviderCost && { unknownProviderCost }),
      ...(errors.length > 0 && { errors }),
      ...(this.quotaMessage !== undefined && { aborted: { reason: 'quota' as const, message: this.quotaMessage } }),
    }
  }

  private buildContextString(context: string | undefined, keys: string[]): string | undefined {
    if (!this.config.includeKeyContext) return context || undefined
    const keyInfo = `Key: ${keys.join(', ')}`
    if (context) return `${context}. ${keyInfo}`
    return keyInfo
  }

  private async translateTexts(
    texts: Array<{ id: string; key: string; value: string }>,
    control: TranslateBatchRequest,
    languages: { source: deepl.SourceLanguageCode; target: deepl.TargetLanguageCode },
    context: string | undefined,
  ): Promise<{ translations: Array<{ id: string; translatedValue: string }>; billedCharacters: number }> {
    const start = Date.now()
    const { sourceLocale, targetLocale } = control

    const formality = this.getFormality(targetLocale)
    const glossaryId = this.config.glossaryIds[targetLocale]
    const fullContext = this.buildContextString(context, texts.map((text) => text.key))

    const options: deepl.TranslateTextOptions = {
      tagHandling: 'xml',
      ignoreTags: ['x'],
      splitSentences: this.config.splitSentences,
      formality,
      modelType: this.config.modelType,
      ...(fullContext && { context: fullContext }),
      ...(glossaryId && { glossary: glossaryId }),
      ...(this.config.customInstructions.length > 0 && {
        extraRequestParameters: {
          custom_instructions: this.config.customInstructions.join('\n'),
        },
      }),
    }

    const characters = texts.reduce((total, text) => total + text.value.length, 0)
    logger.debug(
      `Request ${sourceLocale} → ${targetLocale}: ${texts.length} text(s), ${characters} character(s)`,
    )

    const results = await withRetry(
      () => waitForExecution(
        this.translator.translateText(
          texts.map((text) => text.value),
          languages.source,
          languages.target,
          options,
        ), control),
      {
        ...control,
        retries: this.translationConfig.retries,
        shouldRetry: error => isRetryable(error),
        waitFor: () => undefined,
      },
    )

    const resultArray = Array.isArray(results) ? results : [results]
    let billed = 0
    for (const result of resultArray) {
      billed += result.billedCharacters
    }
    logger.debug(
      `Response ${sourceLocale} → ${targetLocale}: ${resultArray.length} text(s), ${billed} billed character(s), ${Date.now() - start}ms`,
    )

    return {
      translations: texts.map((text, i) => ({
        id: text.id,
        translatedValue: resultArray[i]!.text,
      })),
      billedCharacters: billed,
    }
  }

  private getFormality(targetLocale: string): DeepLConfig['formality'] {
    const configured = this.config.formalityPerLocale[targetLocale]
    if (configured === undefined) return this.config.formality
    const parsed = FormalitySchema.safeParse(configured)
    if (!parsed.success) throw new ConfigError(`Invalid deepl.formalityPerLocale value "${configured}" for ${targetLocale}; expected one of ${FormalitySchema.options.join(', ')}`)
    return parsed.data
  }

  async checkStatus(options: ExecutionControlOptions = {}): Promise<AdapterStatus> {
    const control = createExecutionControl(options)
    try {
      control.throwIfStopped()
      const usage = await control.wait(this.translator.getUsage())
      const character = usage.character
      if (character) {
        return {
          available: !character.limitReached(),
          characterCount: character.count,
          characterLimit: character.limit,
        }
      }
      return { available: true }
    } catch (error) {
      control.throwIfStopped()
      if (isExecutionStopped(error)) throw error
      return { available: false }
    } finally {
      control.dispose()
    }
  }

  validateConfig(config: unknown): void {
    DeepLConfigSchema.parse(config)
  }
}
