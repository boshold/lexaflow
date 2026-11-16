import { compareCodeUnits } from '../utils/compare.js'
import type { LockEntry, TranslationLock } from './manager.js'

export interface LockMergeResult {
  lock: TranslationLock
  /** Ids changed differently on both sides; ours is kept */
  conflicts: string[]
}

type Pick3<T> = { value: T | undefined; conflict: boolean }

function canonical(entry: LockEntry | undefined): string {
  if (entry === undefined) return ''
  const targets = Object.entries(entry.targets).sort(([a], [b]) => compareCodeUnits(a, b))
  const markers = (locales: readonly string[] | undefined): string[] =>
    [...new Set(locales ?? [])].filter(locale => locale in entry.targets).sort(compareCodeUnits)
  return JSON.stringify([entry.sourceHash, targets, markers(entry.adopted), markers(entry.count)])
}

/** Three-way pick: the side that changed; ours when both changed differently. */
function pick<T>(base: T | undefined, ours: T | undefined, theirs: T | undefined, key: (value: T | undefined) => string): Pick3<T> {
  if (key(ours) === key(theirs)) return { value: ours, conflict: false }
  if (key(ours) === key(base)) return { value: theirs, conflict: false }
  if (key(theirs) === key(base)) return { value: ours, conflict: false }
  return { value: ours, conflict: true }
}

/** Both sides kept the source hash: merge the target hashes and adopted markers per locale, count markers as a union. */
function mergeTargets(base: LockEntry | undefined, ours: LockEntry, theirs: LockEntry): Pick3<LockEntry> {
  const baseEntry = base?.sourceHash === ours.sourceHash ? base : undefined
  const locales = [...new Set([...Object.keys(ours.targets), ...Object.keys(theirs.targets)])].sort(compareCodeUnits)
  const targets: Record<string, string> = {}
  const adopted: string[] = []
  let conflict = false
  const isAdopted = (entry: LockEntry | undefined, locale: string): boolean | undefined =>
    entry === undefined || !(locale in entry.targets) ? undefined : (entry.adopted ?? []).includes(locale)
  for (const locale of locales) {
    const target = pick(baseEntry?.targets[locale], ours.targets[locale], theirs.targets[locale], value => value ?? '')
    const marker = pick(isAdopted(baseEntry, locale), isAdopted(ours, locale), isAdopted(theirs, locale), value => String(value))
    conflict ||= target.conflict || marker.conflict
    if (target.value === undefined) continue
    targets[locale] = target.value
    if (marker.value === true) adopted.push(locale)
  }
  const count = [...new Set([...ours.count ?? [], ...theirs.count ?? []])].filter(locale => locale in targets).sort(compareCodeUnits)
  return { value: { sourceHash: ours.sourceHash, targets, ...(adopted.length > 0 ? { adopted } : {}), ...(count.length > 0 ? { count } : {}) }, conflict }
}

/**
 * Three-way merge of lock files per entry, for a git merge driver: takes the side that changed an entry
 * (or a locale of it, when both kept the source hash); when both changed it differently, keeps ours and
 * reports the id.
 */
export function mergeLockVersions(base: TranslationLock, ours: TranslationLock, theirs: TranslationLock): LockMergeResult {
  const ids = [...new Set([...Object.keys(base.entries), ...Object.keys(ours.entries), ...Object.keys(theirs.entries)])].sort(compareCodeUnits)
  const entries: Record<string, LockEntry> = {}
  const conflicts: string[] = []
  for (const id of ids) {
    const [b, o, t] = [base.entries[id], ours.entries[id], theirs.entries[id]]
    let merged = pick(b, o, t, canonical)
    if (merged.conflict && o !== undefined && t !== undefined && o.sourceHash === t.sourceHash) merged = mergeTargets(b, o, t)
    if (merged.conflict) conflicts.push(id)
    if (merged.value !== undefined) entries[id] = merged.value
  }
  return { lock: { version: ours.version, entries }, conflicts }
}
