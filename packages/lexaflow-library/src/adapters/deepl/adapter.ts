import * as deepl from 'deepl-node'
import type {
  TranslationAdapter,
  TranslateBatchRequest,
  TranslateBatchResult,
  AdapterStatus,
} from '../../types/adapter.js'
import type { DeepLConfig, TranslationConfig } from '../../types/config.js'
import { groupByContext } from './context-grouper.js'
import { createBatches } from './batcher.js'
import { DeepLConfigSchema } from './schema.js'

export class DeepLAdapter implements TranslationAdapter {
  readonly name = 'deepl'
  private translator: deepl.Translator
  private config: DeepLConfig
  private translationConfig: TranslationConfig

  constructor(config: DeepLConfig, translationConfig: TranslationConfig) {
    this.config = config
    this.translationConfig = translationConfig
    this.translator = new deepl.Translator(config.apiKey)
  }

  async translateBatch(request: TranslateBatchRequest): Promise<TranslateBatchResult> {
    const groups = groupByContext(
      request.texts.map((t) => ({
        key: t.key,
        value: t.value,
        context: t.context,
      })),
    )

    const translations: Array<{ key: string; translatedValue: string }> = []
    const errors: Array<{ key: string; error: string }> = []
    let billedCharacters = 0

    // Collect all batches across groups
    const allBatches: Array<{ texts: Array<{ key: string; value: string }>; context?: string }> = []
    for (const group of groups) {
      for (const batch of createBatches(group.texts, group.context)) {
        allBatches.push({ texts: batch.texts, context: batch.context })
      }
    }

    // Execute with concurrency limit
    const limit = this.translationConfig.concurrency
    for (let i = 0; i < allBatches.length; i += limit) {
      const chunk = allBatches.slice(i, i + limit)
      const settled = await Promise.allSettled(
        chunk.map(b => this.translateTexts(b.texts, request.sourceLocale, request.targetLocale, b.context)),
      )

      for (let j = 0; j < settled.length; j++) {
        const result = settled[j]!
        if (result.status === 'fulfilled') {
          translations.push(...result.value.translations)
          billedCharacters += result.value.billedCharacters
        } else {
          if (this.translationConfig.failureMode === 'abort') {
            throw result.reason
          }
          for (const text of chunk[j]!.texts) {
            errors.push({
              key: text.key,
              error: result.reason instanceof Error ? result.reason.message : String(result.reason),
            })
          }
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
    const keyInfo = `Key: ${keys.join(', ')}`
    if (context) return `${context}. ${keyInfo}`
    return keyInfo
  }

  private async translateTexts(
    texts: Array<{ key: string; value: string }>,
    sourceLocale: string,
    targetLocale: string,
    context?: string,
  ): Promise<{ translations: Array<{ key: string; translatedValue: string }>; billedCharacters: number }> {
    const sourceLang = sourceLocale.toUpperCase() as deepl.SourceLanguageCode
    const targetLang = targetLocale.toUpperCase() as deepl.TargetLanguageCode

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
      ...(glossaryId && { glossaryId }),
      ...(this.config.customInstructions.length > 0 && {
        extraRequestParameters: {
          custom_instructions: this.config.customInstructions.join('\n'),
        },
      }),
    }

    const results = await this.withRetries(() => this.translator.translateText(
      texts.map((text) => text.value),
      sourceLang,
      targetLang,
      options,
    ))

    const resultArray = Array.isArray(results) ? results : [results]
    let billed = 0
    for (const result of resultArray) {
      billed += result.billedCharacters
    }

    return {
      translations: texts.map((text, i) => ({
        key: text.key,
        translatedValue: resultArray[i]!.text,
      })),
      billedCharacters: billed,
    }
  }

  private async withRetries<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.translationConfig.retries; attempt++) {
      try {
        return await fn()
      } catch (err) {
        lastError = err
        if (attempt < this.translationConfig.retries) {
          await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt))
        }
      }
    }
    throw lastError
  }

  private getFormality(targetLocale: string): string {
    return this.config.formalityPerLocale[targetLocale] ?? this.config.formality
  }

  async checkStatus(): Promise<AdapterStatus> {
    try {
      const usage = await this.translator.getUsage()
      const character = usage.character
      if (character) {
        return {
          available: !character.limitReached(),
          characterCount: character.count,
          characterLimit: character.limit,
        }
      }
      return { available: true }
    } catch {
      return { available: false }
    }
  }

  validateConfig(config: unknown): void {
    DeepLConfigSchema.parse(config)
  }
}
