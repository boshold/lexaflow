import type { PendingGroup } from '../types/engine.js'
import type { MessageWorkPlan } from '../types/work-planner.js'
import { parseGroupId } from '../utils/identity.js'

export const PENDING_GROUPS_PER_LOCALE = 50

/** Pending groups of a plan, at most {@link PENDING_GROUPS_PER_LOCALE} per locale, and how many were left out per locale. */
export function listPendingGroups(pending: MessageWorkPlan['pending']): { groups: PendingGroup[]; omitted: Record<string, number> } {
  const groups: PendingGroup[] = []
  const listed: Record<string, number> = {}
  const omitted: Record<string, number> = {}
  for (const { id, locale, reason } of pending) {
    const count = listed[locale] ?? 0
    if (count >= PENDING_GROUPS_PER_LOCALE) {
      omitted[locale] = (omitted[locale] ?? 0) + 1
      continue
    }
    listed[locale] = count + 1
    const [namespace, key] = parseGroupId(id)
    groups.push({ locale, namespace, key: key.map(String).join('.'), reason })
  }
  return { groups, omitted }
}
