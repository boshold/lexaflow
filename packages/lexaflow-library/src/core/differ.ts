import type { TranslationEntry } from '../types/entry.js'
import type { DiffResult } from '../types/diff.js'
import type { TranslationLog } from '../log/manager.js'
import { hash } from '../log/hasher.js'

interface DiffOptions {
  force?: boolean
}

function compositeKey(namespace: string, key: string): string {
  return `${namespace}::${key}`
}

export function diff(
  entries: TranslationEntry[],
  log: TranslationLog,
  targetLocales: string[],
  options: DiffOptions = {},
): DiffResult {
  const newKeys: TranslationEntry[] = []
  const changedKeys: TranslationEntry[] = []
  const unchangedKeys: TranslationEntry[] = []
  const missingPerLocale = new Map<string, TranslationEntry[]>(
    targetLocales.map(locale => [locale, []]),
  )

  const sourceKeySet = new Set<string>()

  for (const entry of entries) {
    const ck = compositeKey(entry.namespace, entry.key)
    sourceKeySet.add(ck)
    const logEntry = log.entries[ck]

    if (options.force) {
      changedKeys.push(entry)
    } else if (!logEntry) {
      newKeys.push(entry)
    } else {
      const currentHash = hash(entry.value)
      if (logEntry.sourceHash !== currentHash) {
        changedKeys.push(entry)
      } else {
        unchangedKeys.push(entry)
      }
    }

    // Per-locale missing check (only for entries that exist in the log)
    if (logEntry) {
      for (const locale of targetLocales) {
        if (!logEntry.targets[locale]) {
          missingPerLocale.get(locale)!.push(entry)
        }
      }
    }
  }

  // Orphaned: in log but not in source
  const orphanedKeys: string[] = []
  for (const logKey of Object.keys(log.entries)) {
    if (!sourceKeySet.has(logKey)) {
      orphanedKeys.push(logKey)
    }
  }

  return { newKeys, changedKeys, unchangedKeys, orphanedKeys, missingPerLocale }
}
