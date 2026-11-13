import type { TranslationEntry } from './entry.js'

export interface DiffResult {
  newKeys: TranslationEntry[]
  changedKeys: TranslationEntry[]
  unchangedKeys: TranslationEntry[]
  orphanedKeys: string[]
  missingPerLocale: Map<string, TranslationEntry[]>
  /** With `force`: unchanged entries kept because every target locale was adopted */
  keptAdopted: TranslationEntry[]
}
