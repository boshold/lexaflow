import { z } from 'zod'
import { compareCodeUnits } from '../utils/compare.js'
import { createGroupId, parseGroupId } from '../utils/identity.js'
import { parseGroupLock, serializeGroupLock } from './v8-codec.js'
import { GroupLockError } from './v8-errors.js'
import { GroupLockSchema } from './v8-schema.js'
import type { GroupLock, LockGroup, TargetState } from './v8-schema.js'

export interface GroupLockMergeInput {
  lock: unknown
  namespace: string
}

export interface GroupLockMergeResult {
  lock: GroupLock
  added: number
  unchanged: number
  conflicts: string[]
}

export function readGroupMergeLock(raw: unknown, path: string): GroupLock {
  if (typeof raw === 'string') return parseGroupLock(raw, path)
  const version = z.object({ version: z.unknown() }).safeParse(raw)
  if (version.success && Object.hasOwn(version.data, 'version') && version.data.version !== 8) {
    throw new GroupLockError('LOCK_UNSUPPORTED_VERSION', path,
      `Unsupported lock version ${JSON.stringify(version.data.version)}; expected grouped v8. Back up and explicitly rebuild/adopt legacy locks.`, [['version']])
  }
  const valid = GroupLockSchema.safeParse(raw)
  if (!valid.success) {
    throw new GroupLockError('LOCK_INVALID_SCHEMA', path, valid.error.message,
      valid.error.issues.map(issue => issue.path), { cause: valid.error })
  }
  return valid.data
}

export function groupTargetKey(target: TargetState | undefined): string {
  if (target === undefined) return ''
  return JSON.stringify([target.valueHash, target.inputHash, target.origin, target.count ?? null,
    target.reviewed ? [target.reviewed.valueHash, target.reviewed.policyHash, target.reviewed.checks] : null])
}

export function finishGroupMerge(destination: GroupLock, groups: Record<string, LockGroup>, inputs: readonly GroupLock[]): GroupLock {
  const candidate: GroupLock = { version: 8, revision: destination.revision, groups }
  if (serializeGroupLock(candidate) === serializeGroupLock(destination)) return candidate
  const revision = inputs.reduce((highest, input) => Math.max(highest, input.revision), destination.revision) + 1
  if (!Number.isSafeInteger(revision)) {
    throw new GroupLockError('LOCK_INVALID_SCHEMA', '<merge>', 'Merged revision exceeds the safe integer range', [['revision']])
  }
  return { ...candidate, revision }
}

export function mergeGroupLocks(destination: unknown, inputs: readonly GroupLockMergeInput[]): GroupLockMergeResult {
  const current = readGroupMergeLock(destination, '<destination>')
  const sources = inputs.map((input, index) => ({
    lock: readGroupMergeLock(input.lock, `<input ${index + 1}>`),
    namespace: z.string().parse(input.namespace),
  }))
  const groups = structuredClone(current.groups)
  const added = new Set<string>()
  const unchanged = new Set<string>()
  const conflicts = new Set<string>()
  for (const { lock, namespace } of sources) {
    for (const id of Object.keys(lock.groups).sort(compareCodeUnits)) {
      const [, runtimeKey] = parseGroupId(id)
      const remapped = createGroupId(namespace, runtimeKey)
      const group = lock.groups[id]!
      const targets = groups[remapped]?.targets ?? {}
      for (const locale of Object.keys(group.targets).sort(compareCodeUnits)) {
        const target = group.targets[locale]!
        const pair = JSON.stringify([remapped, locale])
        if (!Object.hasOwn(targets, locale)) {
          Object.defineProperty(targets, locale, { value: structuredClone(target), enumerable: true, writable: true, configurable: true })
          added.add(pair)
        } else if (groupTargetKey(targets[locale]) === groupTargetKey(target)) {
          if (Object.hasOwn(current.groups[remapped]?.targets ?? {}, locale)) unchanged.add(pair)
        } else conflicts.add(pair)
      }
      groups[remapped] = { targets }
    }
  }
  return {
    lock: finishGroupMerge(current, groups, sources.map(source => source.lock)),
    added: added.size, unchanged: unchanged.size, conflicts: [...conflicts].sort(compareCodeUnits),
  }
}
