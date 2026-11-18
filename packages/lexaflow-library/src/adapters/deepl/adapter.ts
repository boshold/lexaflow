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
import { withRetry } from '../../utils/retry.js'
import { createLogger } from '../../utils/logger.js'

const logger = createLogger('deepl')

export class DeepLAdapter implements TranslationAdapter {
  readonly name = 'deepl'
  private translator: deepl.Translator
  private config: DeepLConfig
  private translationConfig: TranslationConfig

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
    const groups = groupByContext(request.texts)
    const allBatches = groups.flatMap(g => createBatches(g.texts, g.context, this.config.batchSize))

    const translations: Array<{ id: string; translatedValue: string }> = []
    const errors: Array<{ id: string; error: string }> = []
    let billedCharacters = 0

    const settled = await mapConcurrent(
      allBatches,
      this.translationConfig.concurrency,
      (batch) =>
        this.translateTexts(
          batch.texts,
          request.sourceLocale,
          request.targetLocale,
          batch.context,
          request,
        ),
      { ...request, stopOnError: this.translationConfig.failureMode === 'abort' },
    )

    for (let i = 0; i < settled.length; i++) {
      const result = settled[i]!
      if (result.status === 'fulfilled') {
        translations.push(...result.value.translations)
        billedCharacters += result.value.billedCharacters
      } else {
        if (isExecutionStopped(result.reason) || this.translationConfig.failureMode === 'abort') {
          throw result.reason
        }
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
      ...(errors.length > 0 && { errors }),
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
    sourceLocale: string,
    targetLocale: string,
    context: string | undefined,
    control: ExecutionControlOptions,
  ): Promise<{ translations: Array<{ id: string; translatedValue: string }>; billedCharacters: number }> {
    const start = Date.now()
    const sourceLang = toDeepLSource(sourceLocale)
    const targetLang = toDeepLTarget(targetLocale)

    const formality = this.getFormality(targetLocale)
    const glossaryId = this.config.glossaryIds[targetLocale]
    const fullContext = this.buildContextString(context, texts.map((text) => text.key))

    const options: deepl.TranslateTextOptions = {
      tagHandling: 'xml',
      ignoreTags: ['x'],
      splitSentences: this.config.splitSentences as deepl.SentenceSplittingMode,
      formality: formality as deepl.Formality,
      modelType: this.config.modelType as deepl.ModelType,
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
          sourceLang,
          targetLang,
          options,
        ), control),
      {
        ...control,
        retries: this.translationConfig.retries,
        shouldRetry: (error) =>
          error instanceof deepl.TooManyRequestsError || error instanceof deepl.ConnectionError,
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

  private getFormality(targetLocale: string): string {
    return this.config.formalityPerLocale[targetLocale] ?? this.config.formality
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
