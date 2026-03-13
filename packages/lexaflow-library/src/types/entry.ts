export type PluralForm = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other'
export type ContextVariant = 'male' | 'female' | 'neutral'

export interface TranslationEntry {
  key: string
  namespace: string
  value: string
  context?: string
  example?: string
  pluralForm?: PluralForm
  contextVariant?: ContextVariant
  baseKey: string
  isRaw?: boolean
}

export interface TranslatedEntry extends TranslationEntry {
  translatedValue: string
  targetLocale: string
}
