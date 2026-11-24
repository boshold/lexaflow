import { z } from 'zod'
import { compareCodeUnits } from '../utils/compare.js'
import { GroupLockError } from './v8-errors.js'
import { GroupIdSchema, GroupLockSchema, TargetStateSchema } from './v8-schema.js'
import type { GroupLock, TargetState } from './v8-schema.js'

export function emptyGroupLock(): GroupLock {
  return { version: 8, revision: 0, groups: {} }
}

function validate(raw: unknown, path: string): GroupLock {
  const result = GroupLockSchema.safeParse(raw)
  if (!result.success) {
    throw new GroupLockError('LOCK_INVALID_SCHEMA', path, result.error.message,
      result.error.issues.map(issue => issue.path), { cause: result.error })
  }
  return result.data
}

export function parseGroupLock(raw: string, path: string): GroupLock {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (cause) {
    throw new GroupLockError('LOCK_INVALID_JSON', path, 'Invalid lock JSON', [], { cause })
  }
  const version = z.looseObject({ version: z.unknown() }).safeParse(parsed)
  if (version.success && Object.hasOwn(version.data, 'version') && version.data.version !== 8) {
    throw new GroupLockError('LOCK_UNSUPPORTED_VERSION', path,
      `Unsupported lock version ${JSON.stringify(version.data.version)}; expected grouped v8. Back up and explicitly rebuild/adopt legacy locks.`, [['version']])
  }
  const disk = z.looseObject({ groups: z.unknown() }).safeParse(parsed)
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    && disk.success && typeof disk.data.groups === 'object' && disk.data.groups !== null && !Array.isArray(disk.data.groups)) {
    const entries = Object.entries(disk.data.groups)
    if (entries.some(([key, value]) => key === '~' && value === null)) {
      const groups = Object.fromEntries(entries.filter(([key]) => key !== '~'))
      parsed = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, key === 'groups' ? groups : value]))
    }
  }
  return validate(parsed, path)
}

export function serializeGroupLock(lock: GroupLock): string {
  const valid = validate(lock, '<lock>')
  return renderGroupLock(valid.revision, renderGroups(valid))
}

/** Revision-independent part of the serialized lock; combine with `renderGroupLock`. */
export function serializeGroupLockPayload(lock: GroupLock): string {
  return renderGroups(validate(lock, '<lock>'))
}

/** For a lock this caller just parsed or validated; skips the second schema pass. */
export function renderValidatedGroupLockPayload(lock: GroupLock): string {
  return renderGroups(lock)
}

export function renderGroupLock(revision: number, payload: string): string {
  return `{\n  "version": 8,\n  "revision": ${GroupLockSchema.shape.revision.parse(revision)},\n  "groups": {\n${payload}    "~": null\n  }\n}\n`
}

function renderGroups(valid: GroupLock): string {
  return Object.keys(valid.groups).sort(compareCodeUnits).map((id) => {
    const group = valid.groups[id]!
    const targets = Object.keys(group.targets).sort(compareCodeUnits).map((locale) => {
      const target = group.targets[locale]!
      const ordered = {
        valueHash: target.valueHash, inputHash: target.inputHash, origin: target.origin,
        ...(target.meaningConflict ? { meaningConflict: target.meaningConflict } : {}),
        ...(target.count ? { count: true } : {}),
        ...(target.reviewed ? { reviewed: {
          valueHash: target.reviewed.valueHash, policyHash: target.reviewed.policyHash, checks: target.reviewed.checks,
        } } : {}),
      }
      return `${JSON.stringify(locale)}:${JSON.stringify(ordered)}`
    }).join(',')
    return `    ${JSON.stringify(id)}: {"targets":{${targets}}},\n`
  }).join('')
}

export interface GroupTargetPatch { readonly id: string, readonly target?: TargetState | undefined }

/** Revision changes belong to the committing transaction, not payload assembly. */
export function withGroupTargets(lock: GroupLock, locale: string, patches: readonly GroupTargetPatch[]): GroupLock {
  return withValidatedGroupTargets(validate(lock, '<lock>'), locale, patches)
}

/** `withGroupTargets` for a lock this caller just parsed or validated; patches are still parsed. */
export function withValidatedGroupTargets(valid: GroupLock, locale: string, patches: readonly GroupTargetPatch[]): GroupLock {
  z.string().min(1).parse(locale)
  const groups = { ...valid.groups }
  const touched = new Set<string>()
  for (const { id, target } of patches) {
    GroupIdSchema.parse(id)
    const state = target === undefined ? undefined : TargetStateSchema.parse(target)
    if (!touched.has(id)) {
      touched.add(id)
      groups[id] = { targets: { ...groups[id]?.targets } }
    }
    const targets = groups[id]!.targets
    if (state === undefined) delete targets[locale]
    else Object.defineProperty(targets, locale, { value: state, enumerable: true, configurable: true, writable: true })
  }
  for (const id of touched) if (Object.keys(groups[id]!.targets).length === 0) delete groups[id]
  return { ...valid, groups }
}

export function withGroupTarget(lock: GroupLock, id: string, locale: string, target: TargetState | undefined): GroupLock {
  return withGroupTargets(lock, locale, [{ id, target }])
}
