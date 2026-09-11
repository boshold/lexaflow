import type { TranslationEntry } from '../types/entry.js'

export function compositeKey(namespace: string, key: string): string {
  return `${namespace}::${key}`
}

export function entryId(
  entry: Pick<TranslationEntry, 'namespace' | 'key' | 'pluralForm' | 'contextVariant'>,
): string {
  return `${entry.namespace}::${entry.key}::${entry.pluralForm ?? ''}::${entry.contextVariant ?? ''}`
}
