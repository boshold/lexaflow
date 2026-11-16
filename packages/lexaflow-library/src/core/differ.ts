import type { TranslationEntry } from '../types/entry.js'
import type { DiffResult } from '../types/diff.js'
import type { TranslationLock } from '../lock/manager.js'
import { hash } from '../lock/hasher.js'
import { entryId } from '../utils/composite-key.js'

interface DiffOptions {
  force?: boolean
  /** With `force`: also retranslate values accepted with `adopt` */
  includeAdopted?: boolean
}

export function diff(
  entries: TranslationEntry[],
  lock: TranslationLock,
  targetLocales: string[],
  options: DiffOptions = {},
): DiffResult {
  const newKeys: TranslationEntry[] = []
  const changedKeys: TranslationEntry[] = []
  const unchangedKeys: TranslationEntry[] = []
  const keptAdopted: TranslationEntry[] = []
  const missingPerLocale = new Map<string, TranslationEntry[]>(
    targetLocales.map(locale => [locale, []]),
  )

  const sourceKeySet = new Set<string>()

  for (const entry of entries) {
    const id = entryId(entry)
    sourceKeySet.add(id)
    const lockEntry = lock.entries[id]

    if (options.force) {
      const keep = !options.includeAdopted
        && lockEntry !== undefined
        && lockEntry.sourceHash === hash(entry.value)
        && targetLocales.length > 0
        && targetLocales.every(locale => lockEntry.adopted?.includes(locale) === true)
      if (keep) {
        unchangedKeys.push(entry)
        keptAdopted.push(entry)
      } else {
        changedKeys.push(entry)
      }
    } else if (!lockEntry) {
      newKeys.push(entry)
    } else {
      const currentHash = hash(entry.value)
      if (lockEntry.sourceHash !== currentHash) {
        changedKeys.push(entry)
      } else {
        unchangedKeys.push(entry)
      }
    }

    // Per-locale missing check (only for entries that exist in the lock)
    if (lockEntry) {
      for (const locale of targetLocales) {
        if (!lockEntry.targets[locale] || lockEntry.outdated?.includes(locale)) {
          missingPerLocale.get(locale)!.push(entry)
        }
      }
    }
  }

  // Orphaned: in lock but not in source
  const orphanedKeys: string[] = []
  for (const lockKey of Object.keys(lock.entries)) {
    if (!sourceKeySet.has(lockKey)) {
      orphanedKeys.push(lockKey)
    }
  }

  return { newKeys, changedKeys, unchangedKeys, orphanedKeys, missingPerLocale, keptAdopted }
}

/**
 * Detect output files that have drifted from what the lock expects.
 * Compares actual output values against stored target hashes in lock.
 * Only checks entries whose source is unchanged (changed/new already get re-translated).
 */
export function detectDrift(
  entries: TranslationEntry[],
  lock: TranslationLock,
  locales: string[],
  outputsByLocale: Map<string, Map<string, string>>,
): Map<string, TranslationEntry[]> {
  const driftedPerLocale = new Map<string, TranslationEntry[]>(
    locales.map(locale => [locale, []]),
  )

  for (const entry of entries) {
    const id = entryId(entry)
    const lockEntry = lock.entries[id]
    if (!lockEntry) continue

    // Only check entries whose source hasn't changed
    if (lockEntry.sourceHash !== hash(entry.value)) continue

    for (const locale of locales) {
      const expectedHash = lockEntry.targets[locale]
      if (!expectedHash) continue // missing locale handled by missingPerLocale

      const outputs = outputsByLocale.get(locale)
      const actualValue = outputs?.get(id) ?? outputs?.get(entry.key)

      if (actualValue === undefined || hash(actualValue) !== expectedHash) {
        driftedPerLocale.get(locale)!.push(entry)
      }
    }
  }

  return driftedPerLocale
}
