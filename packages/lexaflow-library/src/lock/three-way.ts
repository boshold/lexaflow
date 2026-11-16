import { compareCodeUnits } from '../utils/compare.js'
import type { LockEntry, TranslationLock } from './manager.js'
import { joinReviewMemory } from './review-memory.js'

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
  const reviewed = Object.entries(entry.reviewed ?? {}).filter(([locale]) => locale in entry.targets).sort(([a], [b]) => compareCodeUnits(a, b))
  return JSON.stringify([entry.sourceHash, targets, markers(entry.adopted), markers(entry.count), reviewed, markers(entry.outdated)])
}

/** Three-way pick: the side that changed; ours when both changed differently. */
function pick<T>(base: T | undefined, ours: T | undefined, theirs: T | undefined, key: (value: T | undefined) => string): Pick3<T> {
  if (key(ours) === key(theirs)) return { value: ours, conflict: false }
  if (key(ours) === key(base)) return { value: theirs, conflict: false }
  if (key(theirs) === key(base)) return { value: ours, conflict: false }
  return { value: ours, conflict: true }
}

/**
 * Both sides kept the source hash: merge the target hashes, adopted and outdated markers and review memory per locale,
 * count markers as a union. An outdated marker changed differently on both sides is kept. Review memory changed on both sides joins the checks of the same value, otherwise
 * keeps ours, without a conflict.
 */
function mergeTargets(base: LockEntry | undefined, ours: LockEntry, theirs: LockEntry): Pick3<LockEntry> {
  const baseEntry = base?.sourceHash === ours.sourceHash ? base : undefined
  const locales = [...new Set([...Object.keys(ours.targets), ...Object.keys(theirs.targets)])].sort(compareCodeUnits)
  const targets: Record<string, string> = {}
  const adopted: string[] = []
  const outdated: string[] = []
  const reviewed: Record<string, string> = {}
  let conflict = false
  const flag = (entry: LockEntry | undefined, locale: string, field: 'adopted' | 'outdated'): boolean | undefined =>
    entry === undefined || !(locale in entry.targets) ? undefined : (entry[field] ?? []).includes(locale)
  for (const locale of locales) {
    const target = pick(baseEntry?.targets[locale], ours.targets[locale], theirs.targets[locale], value => value ?? '')
    const marker = pick(flag(baseEntry, locale, 'adopted'), flag(ours, locale, 'adopted'), flag(theirs, locale, 'adopted'), value => String(value))
    const stale = pick(flag(baseEntry, locale, 'outdated'), flag(ours, locale, 'outdated'), flag(theirs, locale, 'outdated'), value => String(value))
    conflict ||= target.conflict || marker.conflict
    if (target.value === undefined) continue
    targets[locale] = target.value
    if (marker.value === true) adopted.push(locale)
    if (stale.value === true || stale.conflict) outdated.push(locale)
    const memory = pick(baseEntry?.reviewed?.[locale], ours.reviewed?.[locale], theirs.reviewed?.[locale], value => value ?? '')
    const value = memory.conflict ? joinReviewMemory(ours.reviewed?.[locale], theirs.reviewed?.[locale]) ?? memory.value : memory.value
    if (value !== undefined) reviewed[locale] = value
  }
  const count = [...new Set([...ours.count ?? [], ...theirs.count ?? []])].filter(locale => locale in targets).sort(compareCodeUnits)
  return {
    value: {
      sourceHash: ours.sourceHash,
      targets,
      ...(adopted.length > 0 ? { adopted } : {}),
      ...(count.length > 0 ? { count } : {}),
      ...(Object.keys(reviewed).length > 0 ? { reviewed } : {}),
      ...(outdated.length > 0 ? { outdated } : {}),
    },
    conflict,
  }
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
