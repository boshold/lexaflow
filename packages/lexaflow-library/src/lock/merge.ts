import type { TranslationLock } from './manager.js'

export interface LockMergeInput {
  lock: TranslationLock
  /** Namespace that replaces the namespace of every entry id in `lock` ('' for the root namespace) */
  namespace: string
}

export interface LockMergeCounts {
  /** Entries copied into the target lock */
  added: number
  /** Entries already present with the same content */
  unchanged: number
  /** Entries already present with different content; the target entry is kept */
  conflicts: string[]
}

/** Replaces the namespace part of an entry id (`ns::key::plural::variant`). */
export function withNamespace(id: string, namespace: string): string {
  const separator = id.indexOf('::')
  return separator === -1 ? `${namespace}::${id}` : `${namespace}${id.slice(separator)}`
}

type Entry = TranslationLock['entries'][string]

/** Same source, targets and adopted markers; count markers are merged per locale. */
function sameEntry(a: Entry, b: Entry): boolean {
  return JSON.stringify([a.sourceHash, Object.entries(a.targets).sort(), [...a.adopted ?? []].sort()])
    === JSON.stringify([b.sourceHash, Object.entries(b.targets).sort(), [...b.adopted ?? []].sort()])
}

function withCount(entry: Entry, other: Entry): Entry {
  const count = [...new Set([...entry.count ?? [], ...other.count ?? []])].sort()
  return { ...entry, ...(count.length > 0 && { count }) }
}

/**
 * Copies entries of older locks into `target` under a new namespace, keeping source and
 * target hashes, adopted and count markers, so nothing is retranslated and no hand edit is lost.
 * Mutates `target`. Existing target entries win; count markers of equal entries are merged.
 */
export function mergeLockEntries(target: TranslationLock, inputs: LockMergeInput[]): LockMergeCounts {
  const counts: LockMergeCounts = { added: 0, unchanged: 0, conflicts: [] }
  for (const { lock, namespace } of inputs) {
    for (const [id, entry] of Object.entries(lock.entries)) {
      const newId = withNamespace(id, namespace)
      const existing = target.entries[newId]
      if (!existing) {
        target.entries[newId] = structuredClone(entry)
        counts.added++
      } else if (sameEntry(existing, entry)) {
        target.entries[newId] = withCount(existing, entry)
        counts.unchanged++
      } else {
        counts.conflicts.push(newId)
      }
    }
  }
  return counts
}
