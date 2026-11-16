import { compareCodeUnits } from '../utils/compare.js'
import { emptyGroupLock } from './v8-codec.js'
import { finishGroupMerge, groupTargetKey, readGroupMergeLock } from './group-merge.js'
import type { GroupLock, LockGroup, TargetState } from './v8-schema.js'

export interface GroupLockVersionsResult {
  lock: GroupLock
  conflicts: string[]
}

function ownTarget(group: LockGroup | undefined, locale: string): TargetState | undefined {
  return group && Object.hasOwn(group.targets, locale) ? group.targets[locale] : undefined
}

export function mergeGroupLockVersions(base: unknown, ours: unknown, theirs: unknown): GroupLockVersionsResult {
  const ancestor = base === undefined || (typeof base === 'string' && base.trim() === '')
    ? emptyGroupLock() : readGroupMergeLock(base, '<base>')
  const current = readGroupMergeLock(ours, '<ours>')
  const incoming = readGroupMergeLock(theirs, '<theirs>')
  const groups: Record<string, LockGroup> = {}
  const conflicts: string[] = []
  const ids = [...new Set([...Object.keys(ancestor.groups), ...Object.keys(current.groups), ...Object.keys(incoming.groups)])].sort(compareCodeUnits)
  for (const id of ids) {
    const before = ancestor.groups[id]
    const left = current.groups[id]
    const right = incoming.groups[id]
    const locales = [...new Set([...Object.keys(before?.targets ?? {}), ...Object.keys(left?.targets ?? {}), ...Object.keys(right?.targets ?? {})])].sort(compareCodeUnits)
    const targets: Record<string, TargetState> = {}
    for (const locale of locales) {
      const original = ownTarget(before, locale)
      const oursTarget = ownTarget(left, locale)
      const theirsTarget = ownTarget(right, locale)
      const oursKey = groupTargetKey(oursTarget)
      const theirsKey = groupTargetKey(theirsTarget)
      const baseKey = groupTargetKey(original)
      let selected = oursTarget
      if (oursKey === theirsKey) selected = oursTarget
      else if (oursKey === baseKey) selected = theirsTarget
      else if (theirsKey !== baseKey) conflicts.push(JSON.stringify([id, locale]))
      if (selected !== undefined) {
        Object.defineProperty(targets, locale, { value: structuredClone(selected), enumerable: true, writable: true, configurable: true })
      }
    }
    const beforePresent = before !== undefined
    const oursPresent = left !== undefined
    const theirsPresent = right !== undefined
    const present = oursPresent === theirsPresent ? oursPresent : oursPresent === beforePresent ? theirsPresent : oursPresent
    if (Object.keys(targets).length > 0 || present) groups[id] = { targets }
  }
  return { lock: finishGroupMerge(current, groups, [ancestor, current, incoming]), conflicts: conflicts.sort(compareCodeUnits) }
}
