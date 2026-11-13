import type { TranslatedEntry, TranslationEntry } from './entry.js'

export interface OutputEmitter {
  readonly name: string
  emit(entries: TranslatedEntry[], locale: string, namespace: string): string
  parse(content: string, locale: string, expectedEntries?: TranslationEntry[]): TranslationEntry[]
  getOutputPath(outputDir: string, locale: string, namespace: string): string
  getInterpolationConfig(): OutputInterpolationConfig
}

export interface OutputInterpolationConfig {
  prefix: string
  suffix: string
  escapeLiteral?: (text: string) => string
  /** Send vue-i18n literals (`{'@'}`) and linked messages (`@:key`) as protected tokens. */
  protectVueI18nSyntax?: boolean
  /** Values use vue-i18n pipe plurals (`one | other`); keep the form count in translations. */
  pipePlurals?: boolean
}
