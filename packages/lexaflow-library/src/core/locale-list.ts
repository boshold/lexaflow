import { QA_CHECKS } from '../types/qa.js'
import type { LocaleList, QaCheck, QaConfig, QaSeverityLevel } from '../types/qa.js'

/** Entries for a target locale: a plain list applies to every locale; a map gives `'*'` plus the locale's own entries. */
export function localeListFor(list: LocaleList | undefined, locale: string): string[] {
  if (list === undefined) return []
  if (Array.isArray(list)) return list
  return [...list['*'] ?? [], ...list[locale] ?? []]
}

/** Configured severity of `check` for `locale`: the locale's own entry, else `'*'`; nothing when the default applies */
export function severityFor(qa: Pick<QaConfig, 'severity'> | undefined, check: QaCheck, locale: string): QaSeverityLevel | undefined {
  const configured = qa?.severity?.[check]
  return typeof configured === 'object' ? configured[locale] ?? configured['*'] : configured
}

/** `qa.severity` as plain levels for `locale`, with defaults left out */
export function severitiesFor(qa: Pick<QaConfig, 'severity'> | undefined, locale: string): Partial<Record<QaCheck, QaSeverityLevel>> {
  const result: Partial<Record<QaCheck, QaSeverityLevel>> = {}
  for (const check of QA_CHECKS) {
    const level = severityFor(qa, check, locale)
    if (level !== undefined) result[check] = level
  }
  return result
}
