import type { TranslatedEntry } from '../types/entry.js'
import { entryId } from '../utils/composite-key.js'
import { compareCodeUnits } from '../utils/compare.js'

export interface MergeOptions {
  prune: boolean
  orphanedKeys?: string[]
}

/**
 * Merge newly translated entries with unchanged entries.
 * If prune is enabled, orphaned entry ids are excluded.
 * Result sorted by key for deterministic output.
 */
export function merge(
  translated: TranslatedEntry[],
  unchanged: TranslatedEntry[],
  options: MergeOptions,
): TranslatedEntry[] {
  const orphanedSet = options.prune && options.orphanedKeys
    ? new Set(options.orphanedKeys)
    : undefined

  // Use a map to dedup — new translations win over unchanged
  const merged = new Map<string, TranslatedEntry>()

  // Add unchanged first
  for (const entry of unchanged) {
    if (orphanedSet?.has(entryId(entry))) continue
    const id = compositeId(entry)
    merged.set(id, entry)
  }

  // Translated entries override unchanged
  for (const entry of translated) {
    if (orphanedSet?.has(entryId(entry))) continue
    const id = compositeId(entry)
    merged.set(id, entry)
  }

  const result = [...merged.values()]

  // Sort by key for deterministic output
  result.sort((a, b) => compareCodeUnits(a.key, b.key))

  return result
}

function compositeId(entry: TranslatedEntry): string {
  return `${entry.targetLocale}::${entryId(entry)}`
}
