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

    for (const group of groups) {
      const batches = createBatches(group.texts, group.context)

      for (const batch of batches) {
        try {
          const results = await this.translateTexts(
            batch.texts,
            request.sourceLocale,
            request.targetLocale,
            batch.context,
          )
          translations.push(...results.translations)
          billedCharacters += results.billedCharacters
        } catch (err) {
          if (this.translationConfig.failureMode === 'abort') {
            throw err
          }
          // Continue mode: collect errors
          for (const t of batch.texts) {
            errors.push({
              key: t.key,
              error: err instanceof Error ? err.message : String(err),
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
    const fullContext = this.buildContextString(context, texts.map((t) => t.key))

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

    const results = await this.translator.translateText(
      texts.map((t) => t.value),
      sourceLang,
      targetLang,
      options,
    )

    const resultArray = Array.isArray(results) ? results : [results]
    let billed = 0
    for (const r of resultArray) {
      billed += r.billedCharacters
    }

    return {
      translations: texts.map((t, i) => ({
        key: t.key,
        translatedValue: resultArray[i]!.text,
      })),
      billedCharacters: billed,
    }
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
