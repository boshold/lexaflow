import type { TranslationEntry } from './entry.js'

export interface DiffResult {
  newKeys: TranslationEntry[]
  changedKeys: TranslationEntry[]
  unchangedKeys: TranslationEntry[]
  orphanedKeys: string[]
  missingPerLocale: Map<string, TranslationEntry[]>
}
