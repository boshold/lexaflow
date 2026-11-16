import type { TranslationEntry } from '../types/entry.js'
import type { AdoptLocaleResult } from '../types/engine.js'
import type { TranslationLock } from '../lock/manager.js'
import { keptTargets } from '../lock/manager.js'
import { hash } from '../lock/hasher.js'
import { entryId } from '../utils/composite-key.js'
import { reviewMemoryValueHash } from '../lock/review-memory.js'

export interface AdoptLockResult {
  locales: AdoptLocaleResult[]
  /** Targets of other locales removed because the entry's source hash moved. */
  cleared: number
  changed: boolean
}

/**
 * Accept existing output values as the lock baseline. Mutates `lock`.
 *
 * Per locale and entry with a value in the output: adopt it when the lock has no
 * entry or a different target hash. Matching hashes stay untouched so a changed
 * source still triggers retranslation. When adopting moves `sourceHash`, targets
 * of all non-adopted locales are removed, so they count as missing; those of hand-written locales
 * are kept and listed as outdated.
 *
 * A value that replaces a recorded target hash is a hand edit and is marked as
 * adopted, so `translate --force` keeps it. A value for a locale without a recorded
 * target (empty or new lock) is a baseline and gets no marker.
 */
export function adoptLock(
  entriesByLocale: Map<string, TranslationEntry[]>,
  lock: TranslationLock,
  outputsByLocale: Map<string, Map<string, string>>,
  /** `handWrittenLocales`: kept and listed as outdated when the source hash moves */
  handWritten: readonly string[] = [],
): AdoptLockResult {
  const locales = [...entriesByLocale.keys()]
  const results = new Map<string, AdoptLocaleResult>(
    locales.map(locale => [locale, { locale, adopted: 0, handEdited: 0, unchanged: 0, missing: 0 }]),
  )
  const entriesById = new Map<string, TranslationEntry>()
  const adoptById = new Map<string, Record<string, string>>()
  const handEditedById = new Map<string, Set<string>>()

  // Decide against the lock as it was before this run, so locale order does not matter
  for (const [locale, entries] of entriesByLocale) {
    const result = results.get(locale)!
    const outputs = outputsByLocale.get(locale)
    for (const entry of entries) {
      const id = entryId(entry)
      const fileValue = outputs?.get(id)
      if (fileValue === undefined) {
        result.missing++
        continue
      }
      const fileHash = hash(fileValue)
      const recorded = lock.entries[id]?.targets[locale]
      if (recorded === fileHash) {
        result.unchanged++
        continue
      }
      result.adopted++
      if (recorded !== undefined) {
        result.handEdited++
        handEditedById.set(id, (handEditedById.get(id) ?? new Set()).add(locale))
      }
      entriesById.set(id, entry)
      adoptById.set(id, { ...adoptById.get(id), [locale]: fileHash })
    }
  }

  let cleared = 0
  for (const [id, adopted] of adoptById) {
    const sourceHash = hash(entriesById.get(id)!.value)
    const existing = lock.entries[id]
    const kept = keptTargets(existing, sourceHash, new Set(Object.keys(adopted)), handWritten)
    const targets = kept.targets
    let marked = (existing?.adopted ?? []).filter(locale => !(locale in adopted))
    if (existing && existing.sourceHash !== sourceHash) {
      cleared += Object.keys(existing.targets).filter(locale => !(locale in adopted) && !(locale in targets)).length
      marked = []
    }
    const handEdited = [...marked, ...(handEditedById.get(id) ?? [])]
    const sameSource = existing?.sourceHash === sourceHash
    const count = sameSource ? existing.count ?? [] : []
    const reviewed = Object.fromEntries(Object.entries(sameSource ? existing.reviewed ?? {} : {})
      .filter(([locale, memory]) => !(locale in adopted) || reviewMemoryValueHash(memory) === adopted[locale]))
    lock.entries[id] = {
      sourceHash,
      targets: { ...targets, ...adopted },
      ...(handEdited.length > 0 ? { adopted: handEdited } : {}),
      ...(count.length > 0 ? { count } : {}),
      ...(Object.keys(reviewed).length > 0 ? { reviewed } : {}),
      ...(kept.outdated.length > 0 ? { outdated: kept.outdated } : {}),
    }
  }

  return { locales: locales.map(locale => results.get(locale)!), cleared, changed: adoptById.size > 0 }
}
